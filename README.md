# HScale

Hospital Information System. JavaScript (Node.js + Express, plain HTML/CSS/JS) on SQL Server 2025, hosted by the **HScaleExpress** Windows service.

| Listener | URL |
|---|---|
| HTTP | http://localhost:5050 |
| HTTPS | https://localhost:5443 (self-signed certificate generated into `certs/` on first start) |

Initial sign-in: **HSCALEADMIN / HSCALEADMIN**

## Folder layout

```
HScale_Repo/
├── backend/src/           Node.js API + web host (HScaleExpress)
│   ├── config/            settings loaded from .env
│   ├── db/                SQL Server connection pool (mssql)
│   ├── repositories/      SQL queries, one file per entity
│   ├── services/          business logic (authentication, tokens)
│   ├── middleware/        auth guard, error handling
│   ├── routes/            REST endpoints (/api/auth, /api/health, /api/system)
│   ├── utils/             logger, TLS certificate
│   ├── app.js             Express app
│   └── server.js          starts HTTP 5050 + HTTPS 5443
├── frontend/
│   ├── public/            static sign-in page, css/, js/, assets/
│   └── views/             pages served only to signed-in users (app.html)
├── database/
│   ├── scripts/           numbered, re-runnable T-SQL scripts
│   └── setup.js           creates .env and runs the scripts via sqlcmd
├── service/               install/uninstall the HScaleExpress Windows service
├── logs/                  hscale.log (created at runtime)
└── .env                   local settings and secrets (not committed)
```

## Setup

Requires Node.js 20+, SQL Server 2025 with `sqlcmd`, TCP/IP enabled on port 1433, and mixed-mode (SQL) authentication.

Installing on another machine, or moving the data there: [docs/MIGRATION.md](docs/MIGRATION.md).

**Automated install (new machine, or an extra instance on the same machine).** From an Administrator PowerShell in the
cloned folder:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install.ps1          # installs missing Node.js / sqlcmd / SQL Server 2025, asks for service name, ports and database name
```

Every instance needs its own folder, service name, ports and database name; they share one SQL Server instance.
Unattended: `.\install.ps1 -ServiceName HScaleTest -HttpPort 5051 -HttpsPort 5444 -DatabaseName HScaleTest -NoPrompt`.
The manual steps below remain valid.

```powershell
npm install
npm run setup          # creates DB "HScale", login hscale_app, tables, HSCALEADMIN
npm start              # run in the foreground (Ctrl+C to stop)
```

`npm run setup -- --reset-admin` resets HSCALEADMIN to the default password and unlocks it.

Sample staff for trying out **Users & Roles** (usernames start with `DEMO.`, none can sign in):

```powershell
npm run setup -- --demo-users          # add 13 fictional users across all roles
npm run setup -- --remove-demo-users   # remove them again
```

## Users & Roles (administrators only)

| Screen | URL | API |
|---|---|---|
| Users, grouped by role | `/app#/users` | `GET /api/admin/users` |
| Users in one role | `/app#/users?role=NURSE` | `GET /api/admin/users?role=NURSE` |
| User profile drawer | click a user | `GET /api/admin/users/:id` |
| Roles | `/app#/roles` | `GET /api/admin/roles` |
| Add user | **Add user** button on Users | `POST /api/admin/users` |
| Add role | **Add role** button on Roles | `POST /api/admin/roles` |
| Edit user | click a user | `GET` / `PUT /api/admin/users/:id` |
| Edit role | **Edit role** on a role card | `GET` / `PUT /api/admin/roles/:id` |
| Delete user | **Delete** in the user form | `DELETE /api/admin/users/:id?version=…` |
| Delete role | **Delete** in the role form | `DELETE /api/admin/roles/:id?version=…` |

### Privileges (`014_privileges.sql`)

| Table | Holds |
|---|---|
| `dbo.Privileges` | The 15 privileges (code, name, category) |
| `dbo.RolePrivileges` | Privileges each role gives — edited in the role form |
| `dbo.UserPrivileges` | Extra privileges for one user — **Edit privileges** in the user form |

**Privileges are per hospital** (`015_hospital_scoped_access.sql`). At hospital H a user holds the privileges of the
role they have **at H** plus the extra privileges granted **at H** — nothing carries over to another hospital. The
main role (`Users.RoleId`) only groups users on screen and gives no privileges. Every check in
`backend/src/services/access.js` is "privilege P at hospital H", so new privileges are scoped automatically.

- **System administrator** (`Users.IsSystemAdmin`): every privilege at every hospital. HSCALEADMIN is one and always
  stays one. A trigger adds every system administrator to each new hospital. Only system administrators can create
  hospitals, imaging centers and roles, edit role privileges, or make someone a system administrator.
- **Users & Roles** shows only users of the hospitals where you have "Can access users", grouped by hospital and
  then by the role held there (one hospital: role groups only). System administrators see everyone.
- Changing a user's hospitals or role at H needs "Can edit users" at H. Changing their personal details,
  resetting their password or deleting them needs the privilege at **every** hospital they belong to.
- **Privileges** (`028_privileges_edit.sql`): giving or removing a user's extra privileges at H, and changing which
  privileges H's roles have, needs **"Can edit privileges"** at H. "Can edit users" alone shows them read-only.
  Default roles' privileges stay system-administrator only. On first setup only System Administrator roles got it.
- Nobody can grant a privilege or a role they do not hold at that hospital, or change their own hospitals/privileges.
- **HSCALEADMIN** always has every privilege (it is always an active system administrator) and **only HSCALEADMIN can
  change it**: other users, system administrators included, see it read-only. It cannot be deleted. A database trigger
  also refuses a change to its row made on behalf of another user.

| Privilege | Unlocks today |
|---|---|
| Can access users | Users & Roles and Hospitals screens, viewing users and roles |
| Can edit users | Add/edit users and their hospitals and roles; add/rename hospital roles |
| Can edit privileges | Give or remove a user's privileges; change a hospital role's privileges |
| Can delete users | Delete users and roles |
| Can reset password | Reset another user's password |
| Can add hospital | Add and edit hospitals |
| Can add imaging facilities | Imaging Centers screen, add and edit centers |
| Patients / Orders / Documents | Defined and assignable now; enforced when those modules are built |

### Patients (`016_patients.sql`)

| Table | Holds |
|---|---|
| `dbo.Patients` | `InternalPatientId` (identity), `PatientId`, `IssuerOfPatientId`, demographics, language, contact, address, guarantor, emergency contact, `PatientNotes`, `LASTUPDATEUSERID` |
| `dbo.PatientHospitals` | Hospitals the patient is registered at or has visited — this decides who can see them |
| `dbo.PatientDocuments` | `InternalDocumentId`, `DocumentPath` (file on the server), `DocumentTitle`, `DocumentType`, plus file name, type, size, hospital, uploader |

- **PatientId**: when omitted it becomes `IssuerOfPatientId` + `InternalPatientId` (e.g. `MAIN42`). A value you insert or update
  yourself in SQL is kept. `(IssuerOfPatientId, PatientId)` is unique.
- A patient inserted in SQL is linked automatically to the hospital whose issuer it has.
- **Access**: a user sees a patient only if they hold "Can access patients" at one of the patient's hospitals; editing,
  documents and registering use "Can edit patients" / "Can view|add|delete documents" at those hospitals. Deleting a
  patient needs "Can delete patients" at every hospital the patient is linked to.
- **EVENT_QUEUE**: `ADT` `A04` on insert, `A08` on update, `A23` on delete, with `INTERNALPATIENTID` (trigger
  `TR_Patients_EventQueue`, works for SQL changes too).
- **Documents** are stored under `storage/patient-documents/<InternalPatientId>/` (set `DOCUMENTS_DIR` in `.env` to use
  another drive). PDF, JPEG, PNG and TIFF, up to `DOCUMENT_MAX_MB` (25). "Scan with camera" uses the device camera
  on phones and tablets; for a desktop scanner, save the scan as PDF and upload it.

### NPI, specialty and passwords (`013_user_npi_specialty_password.sql`)

- `dbo.Users.NPI` — 10 digits starting with 1 or 2, unique; the app also checks the Luhn check digit (prefix 80840).
- `dbo.Users.Specialty` — free text, with common specialties suggested in the form.
- **Reset password** (user form, administrators): sets a temporary password, unlocks the account and signs the user
  out of every device; they must choose their own at next sign-in. `POST /api/admin/users/:id/reset-password`
- **Change password** (account menu, every user): needs the current password; signs out the user's other sessions.
  `POST /api/auth/change-password`
- `dbo.Users.PasswordChangedAt` — sessions issued before it are refused. Password changes write no `EVENT_QUEUE` row.

### Hospitals and imaging facilities (`010_hospitals_facilities.sql`)

| Table | Holds |
|---|---|
| `dbo.Hospitals` | Name, address, point of contact (name, title, phone, email), `IssuerOfPatientId` (unique, DICOM 0010,0021: max 64 chars, no `\`) |
| `dbo.UserHospitals` | Which hospitals a user belongs to and the role in each — one row per user per hospital |
| `dbo.ImagingFacilities` | Facility name, address and point of contact (name, title, phone, email) |
| `dbo.ImagingFacilityModalities` | The modalities each facility has (its resources) |
| `dbo.Modalities` | DICOM modality codes (CT, MR, US, …) |

Every user belongs to at least one hospital; the app refuses to save a user with none. The user form has a
**Hospitals & roles** section. The **Role** in the Account section stays the user's main role: it drives the
grouping on the Users screen and access to administration. Changing a user's hospitals writes an `UPDATED` event.
| Screen | URL | API |
|---|---|---|
| Hospitals | `/app#/hospitals` | `GET` / `POST /api/admin/hospitals`, `GET` / `PUT /api/admin/hospitals/:id` |
| One hospital: Users | `/app#/hospital/:id?tab=users[&role=CODE]` | `GET /api/admin/users?hospital=:id[&role=CODE]` |
| One hospital: Roles | `/app#/hospital/:id?tab=roles` | `GET /api/admin/roles?hospital=:id` |
| Imaging Centers | `/app#/imaging-centers` | `GET` / `POST /api/admin/imaging-centers`, `GET` / `PUT /api/admin/imaging-centers/:id` |
| Modality list | (Imaging center form) | `GET /api/admin/modalities` |

Inside a hospital, users are grouped by the role they hold **at that hospital** and role counts are that
hospital's; the system-wide Users & Roles screens still group by main role. Hospitals and imaging centers can be
added and edited but not deleted yet (mark them inactive instead).

Deletes run through `dbo.usp_Users_Delete` / `dbo.usp_Roles_Delete` (`009_delete_support.sql`); the app login has
EXECUTE on those and no DELETE permission on the tables. A user cannot be deleted if it is your own account,
HSCALEADMIN, or the last active administrator. A role cannot be deleted while users have it, and ADMIN never can.
Deleting a user keeps its sign-in history and writes an `MFN` / `M02` / `DELETED` event with you as `LASTUPDATEUSERID`.

Edit forms enable **Update** only while at least one field differs from what was loaded, and send only the
changed fields with the record's `version`; a save is refused if someone else changed the record in the meantime.
Change tracking covers every named control in the form, so a new field needs no extra code to take part.
To add a user field end to end: a column in a `database/scripts/` migration, an entry in `USER_COLUMNS`
(`directory.repository.js`), a rule in `USER_RULES` (`admin.service.js`), and the control in `userProfileGroups()`
(`forms.js`).

A user added from the app gets `LASTUPDATEUSERID` = the signed-in administrator and `MustChangePassword = 1`;
the `dbo.Users` trigger then writes an `MFN` / `M02` / `INSERTED` row to `dbo.EVENT_QUEUE` with that administrator
as `LASTUPDATEUSERID`. Adding a role does not create an event (the trigger is on `dbo.Users` only).

`dbo.Users` holds demographics (prefix, first/middle/last name, suffix, gender, date of birth, marital status,
nationality, preferred language), contact details (email, mobile, work phone + extension, emergency contact)
and address (two lines, city, state/province, postal code, country) — see `database/scripts/005_user_profile.sql`.

## Order results (`023_order_results.sql`)

Imaging reports arrive over HL7 (ORU^R01) as text or PDF and are stored in `dbo.OrderResults`, one row per
report version (preliminary, final, corrected). The newest by `ResultDateTime` is the order's current result.

| Screen | API |
|---|---|
| **Result** column on the Orders worklist: status (Final, Preliminary, …), format, number of versions; click to open | `GET /api/orders` (`order.result`) |
| Result viewer: text, or PDF in the browser's viewer, with a version picker | `GET /api/orders/:id/results` |
| PDF file (`?download=1` to save) | `GET /api/orders/:id/results/:resultId/pdf` |

- Needs **Can view order results** (`ORDER_RESULTS_VIEW`) at the order's hospital. On first setup every role and
  user that could see orders got it. Each opening writes `RESULT_VIEWED` to the patient audit log.
- **The interface engine writes results only through `dbo.usp_OrderResults_Receive`**. The app login can only read them.

| Parameter | HL7 source |
|---|---|
| `@AccessionNumber` (or `@InternalOrderId`) | OBR-3 filler / OBR-2 placer order number |
| `@PatientId`, `@IssuerOfPatientId` | PID-3.1, PID-3.4. The procedure refuses a result whose patient differs from the order's |
| `@ResultStatus` | OBR-25 (F, P, C, …) |
| `@ResultFormat` | `TEXT` for TX/FT OBX values, `PDF` for an ED OBX value |
| `@ResultText` | OBX-5 lines joined with line breaks, HL7 escapes already decoded. Optional with a PDF |
| `@PdfBase64` | OBX-5.5 of the ED value (base64) |
| `@ResultDateTime` | OBR-22 or OBX-14, with its UTC offset |
| `@ResultingPhysician` | OBR-32 |
| `@SendingApplication`, `@SendingFacility`, `@MessageControlId` | MSH-3, MSH-4, MSH-10. A repeat delivery is stored once |

It returns one row: `Result` = `OK`, `DUPLICATE`, `ORDER_NOT_FOUND`, `AMBIGUOUS`, `PATIENT_MISMATCH` or `INVALID`,
with a `Message`. Send an AA acknowledgement for `OK`/`DUPLICATE` and an AE (or error queue) otherwise. A final or
corrected result moves an open order to the hospital's **Reported** status (pass `@UpdateOrderStatus = 0` to stop
that), which writes an ORM^O01 `UPDATED` event like any other order change.

## Order documents (`026_order_documents.sql`)

Documents attached to an order (study): order form, consent form, requisition, prior report, … Open them with
**Documents** on an order.

| Action | API | Privilege at the order's hospital |
|---|---|---|
| List | `GET /api/orders/:id/documents` | Can view order documents |
| Upload (multipart: `file`, `title`, `type`) | `POST /api/orders/:id/documents` | Can add order documents |
| Open / download (`?download=1`) | `GET /api/orders/:id/documents/:docId/file` | Can view order documents |
| Delete | `DELETE /api/orders/:id/documents/:docId` | Can delete order documents |

- Files go under `<DOCUMENTS_DIR>/orders/<InternalOrderId>/`; rows in `dbo.OrderDocuments`. PDF, JPEG, PNG or TIFF,
  up to `DOCUMENT_MAX_MB`, checked by content as well as type. Deleting a document, an order or a patient removes the files.
- **Every document added writes `ORU` / `R01` to `EVENT_QUEUE`** with `INTERNALPATIENTID`, `INTERNALSTUDYID`
  (= `InternalOrderId`), the new `INTERNALDOCUMENTID`, `LASTUPDATEUSERID`, `LASTUPDATEUSER` and `EVENT_REASON = INSERTED`.
  A deleted document writes the same with `DELETED`. Trigger `TR_OrderDocuments_Events`, so SQL inserts count too.
- **Every order result writes `ORU` / `R01` with `INTERNALRESULTID`** (`027_result_events.sql`): HL7 results
  (`LASTUPDATEUSER` = sending application) and Report uploads alike. A Report upload writes only this one event, with
  both `INTERNALRESULTID` and `INTERNALDOCUMENTID`. Outbound channels: an event with `INTERNALRESULTID` set is a result;
  read it with the query below. One with only `INTERNALDOCUMENTID` is a non-report document.
- **ORU events carry `INTERNALVISITID`** (`033_oru_visit_id.sql`): the visit of the order, or `NULL` when the order has no visit.

  ```sql
  SELECT r.*, BASE64_ENCODE(r.ResultPdf) AS PdfBase64, d.DocumentPath   -- PdfBase64: HL7 PDFs; DocumentPath: uploaded reports
  FROM dbo.OrderResults r LEFT JOIN dbo.OrderDocuments d ON d.InternalDocumentId = r.InternalDocumentId
  WHERE r.InternalResultId = <INTERNALRESULTID>;
  ```
- **Type `Report`** is for a report that did not arrive over HL7. It must be a PDF. It also becomes a result in
  `dbo.OrderResults` (`ResultStatus = F`, `ResultSource = MANUAL`, `InternalDocumentId` set; the PDF stays in the file),
  shows in the Result column and viewer as "Uploaded by hand", and moves an open order to **Reported** like a
  final HL7 result. Deleting the document removes that result.
- On first setup the three privileges went to roles that can see orders and hold the matching patient document privilege.
- Uploads, opens and deletes are in the Study Audit log (Documents tab).

## Study audit log (`025_study_audit_log.sql`)

`dbo.StudyAuditLog` is the order (study) counterpart of the patient audit log: append-only, one row per changed field,
rows of one change share a `ChangeSetId`, no foreign keys so history outlives the order.

| Recorded | By |
|---|---|
| Order placed (with the values entered), each field changed (status, priority, procedure and diagnosis as their names), order deleted | trigger `TR_Orders_Audit`, so SQL and interface changes are included |
| Result received (status, format, title, physician, sending facility) | trigger `TR_OrderResults_Audit` |
| Order opened, result opened, audit log opened | the app |

Open it with **Study Audit logs** on an order (`GET /api/orders/:id/audit`). Needs **Can view study audit log**
(`ORDERS_AUDIT`) at the order's hospital; on first setup it went to everyone who could read patient audit logs.
Orders that existed before the log get one "Order placed (from event history)" entry.

## Patient insurance (`031_patient_insurance.sql`)
Registration and the patient chart record insurance policies. A patient can have any number; each is Primary, Secondary,
Tertiary or Other, and can be active or inactive. At most one **active** policy per Primary/Secondary/Tertiary level
(error 51002); the company must belong to a hospital the patient is registered at (51003). Policies are deactivated, not deleted.
- `dbo.PatientInsurances`: `InternalPatientInsuranceId`, `InternalPatientId` -> `Patients`, `InsuranceCompanyId` -> `InsuranceCompanies`,
  `InsuranceLevel`, `PolicyNumber`, `GroupNumber`, `PlanName`, subscriber fields, effective/expiration dates, `IsActive`, `Notes`, `RowVer`.
- ADT: registering with policies sends one A04; any patient and/or insurance change sends one A08 per transaction (A23 on delete).
  Changes are also written to the patient audit log.
- `GET /api/patients/insurers` lists the active insurance companies the user can pick from; `insurances` is accepted on
  `POST /api/patients` and `PUT /api/patients/:id`. An insurance company used by patients cannot be deleted.

## Encounters / visits (`030_visits.sql`)

A visit is one encounter of a patient at a hospital. **Many orders can share one visit.** Every new order gets a
visit: a new one (number allocated by the database) or one of the patient's existing visits picked on the form.

- `dbo.Visits`: `InternalVisitId`, `HospitalId`, `InternalPatientId`, `VisitNumber` (`V5000001`, from `dbo.VisitNumberSeq`,
  unique per hospital), `VisitDescription`, `VisitDateTime`, `Height` (cm), `Weight` (kg), `BP` (`120/80`),
  `PatientClass` (HL7 PV1-2: I O E P R B C N U), plus the usual audit columns and `RowVer`.
- `dbo.Orders.InternalVisitId` references the visit (same hospital and patient is enforced by the foreign key).
  Orders that existed before stay `NULL`; the order form lets users move them into a visit.
- `dbo.EVENT_QUEUE.INTERNALVISITID` references `Visits.InternalVisitId` (`ON DELETE SET NULL`). Order events and ORU result/document
  events (`033_oru_visit_id.sql`) carry it, and editing a visit's details writes an `ORM` / `O01` `UPDATED` event and study audit rows for each of its orders.
- `dbo.usp_Visits_Open` opens a visit from SQL or an interface.
- API: `POST /api/orders` takes `visitId` (join) or `visitDescription`, `visitDateTime`, `visitHeight`, `visitWeight`,
  `visitBp`, `visitPatientClass` (new visit); `PUT` takes the same fields plus `visitVersion`;
  `GET /api/orders/visits/:hospitalId?patientId=` lists a patient's visits. Visits use the order privileges.

## LASTUPDATEUSER (`024_last_update_user.sql`)

Every table with `LASTUPDATEUSERID` also has `LASTUPDATEUSER` (`NVARCHAR(100)`), the user name (`dbo.Users.Username`).

- A trigger `TR_<table>_LastUpdateUser` fills it whenever `LASTUPDATEUSERID` is written, so nothing in the app
  or interfaces has to set it. `EVENT_QUEUE` has no such trigger; the event triggers fill it there.
- A statement may set **only** `LASTUPDATEUSER` (an interface or job with no user account, e.g. `N'MIRTH_ORM'`).
  The name is kept and the old `LASTUPDATEUSERID` is cleared, since that user did not make this change. The
  EVENT_QUEUE row and the audit logs then name that value.
- Audit logs and "Updated by" show the user's display name when there is a user id, otherwise exactly the
  `LASTUPDATEUSER` value.
- `LASTUPDATEUSERID` set to NULL (user deleted) keeps the name as history.
- Writing only `LASTUPDATEUSER` / `LASTUPDATEUSERID` / `UpdatedAt` never creates an event or an audit entry.
- New table with `LASTUPDATEUSERID`: `EXEC dbo.usp_Schema_TrackLastUpdateUser N'<table>';` in its script.
- `dbo.usp_OrderResults_Receive` sets `LASTUPDATEUSER` to the sending application when it moves an order to
  Reported, so that change is attributed to it.

## Timestamps and timezone (`040_local_time_offset.sql`)

Every time column (`CreatedAt`, `UpdatedAt`, `EventAt`, `UploadedAt`, `EVENT_QUEUE.EVENT_TIME`, `LastLoginAt`, `OrderDateTime`, `StudyDateTime`, `ResultDateTime`, `VisitDateTime`, `SystemVersion`, `SchemaMigrations`, and so on) are `DATETIMEOFFSET` columns stamped with `SYSDATETIMEOFFSET()`: the SQL Server machine's local time plus its UTC offset. The browser shows every timestamp in that same timezone (with its abbreviation), so a time on screen matches the row in the database. Order date-time fields in the form are entered in the server's timezone too.

- Rows written before the migration keep their instant and read as `+00:00`.
- Order, study and visit times typed in the app are stored with the server's offset for that moment. An HL7 result time keeps its instant and is shown with the server's current offset, so across a daylight-saving change the clock part can differ by the shift while the instant stays correct.
- The timezone is the one Windows is set to on the server; changing it takes effect after the service restarts.
- The migration rebuilds a few indexes and rewrites the columns, so it takes longer on large tables. It has no down-migration: restore the `preupdate` backup to go back.
- Mirth: `EVENT_TIME` now arrives as `DATETIMEOFFSET`; a reader that expects UTC must convert with `SWITCHOFFSET(EVENT_TIME, '+00:00')`.

## Update popup (`034_system_version.sql`)

When a user signs in, the app checks GitHub (public API, no token) for pull requests merged into `main` after the
version this instance has applied, and, if there are any, shows an update popup right after the Welcome popup (before a forced password change).

- **Version of an instance:** the single row of `dbo.SystemVersion` (`LastAppliedPrNumber`, `LastAppliedCommitSha`).
  `0` means nothing applied yet, so a new or old instance shows every merged PR. The app login can only read the table;
  the future update step will write it. `VERSION.json` ships the same two values in the code; at startup a mismatch is
  logged, and HSCALEADMIN sees it in the update payload (`drift`).
- **When it checks:** only at sign-in, and at most once per 10 minutes for the whole server (`UPDATE_CHECK_CACHE_MINUTES`).
  A failed check never blocks sign-in; the previous result is kept and retried after 2 minutes. Only PRs merged into
  `main` count, so a commit pushed straight to `main` shows no popup.
- **Who sees what:** every user sees "A system update is available" with a "Got it" button.
  HSCALEADMIN also sees the PR list and the **Update now** button (see *Updating from the app* below).
  `GET /api/system/updates` only returns the change list to HSCALEADMIN.
- **Settings** (`.env`, all optional): `UPDATE_REPO`, `UPDATE_BRANCH`, `UPDATE_CHECK_CACHE_MINUTES`, and for testing
  `UPDATE_CHECK_SIMULATE=2` (pretend 2 merged PRs are waiting, no GitHub call). Remove the simulate line afterwards.
- Tests: `npm test`.

## Updating from the app

**Update now** (HSCALEADMIN only) starts an on-demand Windows task, because an update has to stop the service and back up the
database, which the service account cannot do. Set it up once, from an elevated PowerShell in the install folder:

```powershell
powershell -ExecutionPolicy Bypass -File tools\install-update-task.ps1          # runs while you are signed in to Windows
powershell -ExecutionPolicy Bypass -File tools\install-update-task.ps1 -StorePassword   # also runs when signed out
```

The task runs `node tools\update.js --apply` as you: download the newest merged release, check it (install, syntax, tests,
migration preview), stop the service, back up the database, swap the code, run migrations, start, health-check. If any step
after the stop fails, the old code and (if migrations had started) the database backup are put back. The page shows
progress, then reloads when the service is back. Progress is in `<install>_Updates\status.json`, the log in `update.log`.

- By hand: `node tools\update.js --dry-run` (checks only), `--apply` (elevated), `--rollback` (undo the last update).
- An update is refused, with nothing changed, when the checks fail, the release is older than the install
  (`--allow-older`), or a migration contains DROP/ALTER/TRUNCATE-style statements (`--accept-risky`). `--force` reinstalls the same commit.
- `.env`, `certs`, `storage` and `logs` are never replaced.

## Windows service

From an **Administrator** terminal:

```powershell
npm run service:install     # installs and starts HScaleExpress
npm run service:uninstall   # stops and removes it
```

Manage it afterwards with `services.msc` or `Get-Service HScaleExpress`.

## Security notes

- Passwords are bcrypt-hashed; sessions are an 8-hour JWT in an HttpOnly, SameSite=Strict cookie.
- 5 wrong passwords lock an account for 15 minutes; every attempt is recorded in `dbo.LoginAudit`.
- The app connects as `hscale_app`, which can only read/update the tables it uses. Its password is generated into `.env`.
- HSCALEADMIN is created with `MustChangePassword = 1`; a change-password screen is the next step.

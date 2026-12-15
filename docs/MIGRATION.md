# Moving HScale to another machine

Two separate things move: **the code** (through GitHub) and **the data** (database backup + uploaded files, never
through GitHub — they hold patient information).

| What | Where it lives | How it moves |
|---|---|---|
| Source code | this folder | GitHub (private repository) |
| Database `HScale` | SQL Server `.\SQLEXPRESS` | `.bak` backup file, copied directly |
| Uploaded documents | `storage/patient-documents/` (or `DOCUMENTS_DIR`) | zip, copied directly |
| Secrets (`.env`) | this folder, not in Git | re-created on the new machine |
| TLS certificate | `certs/`, not in Git | re-generated on the new machine |
| Mirth channels | the Mirth server | Mirth backup, separate |

Choose one:

- **A. Fresh install** — new machine starts empty (new HSCALEADMIN, no patients). Steps 1, 2, 3.
- **B. Move everything** — same patients, orders and documents. Steps 1, 2, 3, 4.

---

## 1. Put the code on GitHub (old machine, once)

**Use a private repository.** The code itself holds no patient data or passwords, but there is no reason to publish
a hospital system's internals.

Before the first commit, check that nothing secret is in the folder:

- `.env` — ignored by `.gitignore`. Keep it that way.
- `certs/`, `storage/`, `logs/`, `node_modules/` — ignored.
- `DatabaseUserForMirth.txt` holds the Mirth database password. It is ignored too, but better kept in a password
  manager than in a text file.

```powershell
cd C:\HIS_Project\HScale_Repo
git init -b main
git add .
git status                                    # check: no .env, no certs, no storage, no DatabaseUserForMirth.txt
git commit -m "HScale initial import"

gh repo create hscale --private --source . --push
# or, without the GitHub CLI: create an empty private repo on github.com, then
# git remote add origin https://github.com/<you>/hscale.git ; git push -u origin main
```

Afterwards, every change is `git add .`, `git commit -m "..."`, `git push`.

---

## 2. Prepare the new machine

Install, in this order (Windows 10/11 or Windows Server):

1. **Node.js 20 or newer** (LTS) — https://nodejs.org . Check: `node --version`
2. **Git** — https://git-scm.com . Check: `git --version`
3. **SQL Server** — 2025 Express or higher. **Must be 2022 or newer**: the result scripts use `BASE64_ENCODE` /
   `BASE64_DECODE` (2025) — use **SQL Server 2025** to match this machine. During install:
   - choose **Mixed Mode** authentication (the app signs in with a SQL login), and add yourself as an administrator;
   - keep the instance name `SQLEXPRESS` (or note yours for `SQLCMD_SERVER` below).
4. **sqlcmd** — installed with SQL Server's command line tools. Check: `sqlcmd -?`
5. In **SQL Server Configuration Manager** → *SQL Server Network Configuration* → *Protocols for SQLEXPRESS*:
   enable **TCP/IP**, set *IPAll → TCP Port* to **1433** (clear *TCP Dynamic Ports*), then restart the SQL Server service.

---

## 3. Install HScale from GitHub

From a normal (not elevated) PowerShell window:

```powershell
cd C:\HIS_Project
git clone https://github.com/<you>/hscale.git HScale_Repo
cd HScale_Repo
npm ci                      # exact package versions from package-lock.json
```

**Option A (fresh install)** — create the database:

```powershell
npm run setup               # creates .env, the HScale database, login hscale_app, all tables, HSCALEADMIN
npm start                   # try it: http://localhost:5050  (HSCALEADMIN / HSCALEADMIN, must change it)
```

If your instance is not `.\SQLEXPRESS`, run `npm run setup` once (it creates `.env`), set `SQLCMD_SERVER=` in
`.env`, and run it again. Setup is safe to repeat.

For **Option B**, do not run setup yet — go to step 4 first.

Then install the Windows service, from an **Administrator** PowerShell:

```powershell
cd C:\HIS_Project\HScale_Repo
npm run service:install     # installs and starts HScaleExpress
```

Open the firewall if other computers will use it:

```powershell
New-NetFirewallRule -DisplayName "HScale" -Direction Inbound -Protocol TCP -LocalPort 5050,5443 -Action Allow
```

---

## 4. Move the data (Option B only)

### 4a. On the old machine

Stop the app so nothing changes during the copy, then back up the database and zip the documents:

```powershell
Stop-Service HScaleExpress
sqlcmd -S .\SQLEXPRESS -E -C -Q "BACKUP DATABASE [HScale] TO DISK = N'C:\HScaleMove\HScale.bak' WITH INIT, COPY_ONLY, CHECKSUM"
Compress-Archive -Path C:\HIS_Project\HScale_Repo\storage\* -DestinationPath C:\HScaleMove\storage.zip
Copy-Item C:\HIS_Project\HScale_Repo\.env C:\HScaleMove\old.env   # for JWT_SECRET and settings; contains secrets
Start-Service HScaleExpress    # if the old machine keeps running until cut-over
```

(Create `C:\HScaleMove` first. The SQL Server service account must be able to write there; if the backup fails
with "Access denied", back up to the instance's `Backup` folder instead.)

Copy `C:\HScaleMove` to the new machine over the network share or an encrypted USB drive. **It contains patient
data and secrets — do not email it or put it in GitHub / cloud storage.** Delete the copies when you are done.

### 4b. On the new machine

```powershell
cd C:\HIS_Project\HScale_Repo

# 1. Restore the database (file names are HScale / HScale_log; adjust the folder to this instance's DATA folder)
sqlcmd -S .\SQLEXPRESS -E -C -Q "RESTORE DATABASE [HScale] FROM DISK = N'C:\HScaleMove\HScale.bak' WITH MOVE N'HScale' TO N'C:\Program Files\Microsoft SQL Server\MSSQL17.SQLEXPRESS\MSSQL\DATA\HScale.mdf', MOVE N'HScale_log' TO N'C:\Program Files\Microsoft SQL Server\MSSQL17.SQLEXPRESS\MSSQL\DATA\HScale_log.ldf', CHECKSUM"

# 2. Uploaded documents
Expand-Archive C:\HScaleMove\storage.zip -DestinationPath .\storage

# 3. Settings, then setup: it recreates login hscale_app with a new password, reconnects it to the restored
#    database (the restored user still points at the old server's login), and applies any scripts newer than the
#    backup. It does not touch existing data.
npm run setup
```

Then copy **`JWT_SECRET`** from `old.env` into the new `.env` if you want users' current sign-ins to stay valid
(otherwise everyone just signs in again — harmless). Leave the new `DB_PASSWORD` as setup generated it.

Start it (`npm start` to try, then `npm run service:install`) and check:

- sign in, open a patient chart and a document, open an order's result and documents;
- `GET http://localhost:5050/api/health` returns OK.

**Document paths:** the database stores each document's full path. If the new folder is not exactly
`C:\HIS_Project\HScale_Repo\storage\patient-documents`, either install to the same path, or rewrite the paths once:

```sql
USE HScale;
DECLARE @Old NVARCHAR(400) = N'C:\HIS_Project\HScale_Repo\storage\patient-documents\';
DECLARE @New NVARCHAR(400) = N'D:\HScale\storage\patient-documents\';     -- the new folder, with trailing \
UPDATE dbo.PatientDocuments SET DocumentPath = @New + SUBSTRING(DocumentPath, LEN(@Old) + 1, 400) WHERE DocumentPath LIKE @Old + N'%';
UPDATE dbo.OrderDocuments   SET DocumentPath = @New + SUBSTRING(DocumentPath, LEN(@Old) + 1, 400) WHERE DocumentPath LIKE @Old + N'%';
```

and set `DOCUMENTS_DIR=D:\HScale\storage\patient-documents` in `.env`. (The app refuses to open a file outside
`DOCUMENTS_DIR`, so the two must agree.)

---

## 5. Mirth

The Mirth database login (`HSCALE_MIRTH`) is a **server** login: a restored database still has the user, but the
new server does not have the login. Recreate and re-link it, with a new password:

```sql
CREATE LOGIN [HSCALE_MIRTH] WITH PASSWORD = N'<new strong password>', DEFAULT_DATABASE = [HScale], CHECK_POLICY = ON;
USE HScale;
ALTER USER [HSCALE_MIRTH] WITH LOGIN = [HSCALE_MIRTH];   -- on a fresh install: CREATE USER [HSCALE_MIRTH] FOR LOGIN [HSCALE_MIRTH];
-- What the channels need (instead of db_owner):
GRANT SELECT, UPDATE ON dbo.EVENT_QUEUE TO [HSCALE_MIRTH];
GRANT EXECUTE ON OBJECT::dbo.usp_OrderResults_Receive TO [HSCALE_MIRTH];
GRANT SELECT ON dbo.OrderResults TO [HSCALE_MIRTH];
GRANT SELECT ON dbo.OrderDocuments TO [HSCALE_MIRTH];
GRANT SELECT ON dbo.Orders TO [HSCALE_MIRTH];
GRANT SELECT ON dbo.Patients TO [HSCALE_MIRTH];
```

Add `SELECT` on any other table a channel reads. Then, in Mirth, update the database connection (server, password)
in each channel, or in the configuration map if the channels read it from there.

If Mirth sends uploaded reports (`DocumentPath`), Mirth must be able to read the documents folder: run it on the
same machine, or share the folder to Mirth's service account (read-only).

---

## 6. After moving

- Change the HSCALEADMIN password if this was a fresh install.
- Keep backups on the new machine: a scheduled `BACKUP DATABASE` plus a copy of `storage\`, kept off the machine.
- Once the new machine is confirmed, stop and uninstall the service on the old one (`npm run service:uninstall`) and
  securely delete the move files.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `npm run setup`: *Could not run sqlcmd* | Install the SQL Server command line tools; reopen PowerShell. |
| Setup: *Login failed* / cannot connect | Use `SQLCMD_SERVER` in `.env` for your instance; you must be a SQL Server admin (Windows login). |
| App: *Login failed for user 'hscale_app'* | Mixed Mode is off — enable it in SSMS (Server properties → Security) and restart SQL Server. |
| App: *Failed to connect to localhost:1433* | TCP/IP not enabled or not on port 1433 (step 2.5). |
| Setup on old SQL Server: *'BASE64_DECODE' is not a recognized function* | Install SQL Server 2025. |
| Documents show *file is no longer on the server* | Storage not copied, or paths differ — see "Document paths". |
| Browser warns about the certificate on https://…:5443 | Expected with the generated self-signed certificate; set `TLS_KEY_PATH` / `TLS_CERT_PATH` for a real one. |

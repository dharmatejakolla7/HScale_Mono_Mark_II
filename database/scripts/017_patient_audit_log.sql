-- HScale: patient audit log (idempotent).
--   * dbo.PatientAuditLog is append-only for the app: it may read and insert, never update or delete.
--   * Registration, field changes, deletes and hospital links are written by triggers, so changes made
--     outside the app are recorded too. Views and document access are written by the app.
--   * One row per changed field; rows written together share a ChangeSetId.
--   * No foreign keys: the history must outlive the patient and the user who acted.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.PatientAuditLog', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.PatientAuditLog
    (
        AuditId           BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_PatientAuditLog PRIMARY KEY,
        ChangeSetId       UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_PatientAuditLog_ChangeSetId DEFAULT NEWID(),
        InternalPatientId BIGINT        NOT NULL,
        PatientId         NVARCHAR(64)  NULL,
        EventType         VARCHAR(20)   NOT NULL
                          CONSTRAINT CK_PatientAuditLog_EventType CHECK (EventType IN
                              ('REGISTERED', 'UPDATED', 'DELETED', 'HOSPITAL_LINKED', 'VIEWED',
                               'DOCUMENT_ADDED', 'DOCUMENT_VIEWED', 'DOCUMENT_DELETED', 'AUDIT_VIEWED')),
        FieldName         NVARCHAR(128) NULL,
        OldValue          NVARCHAR(MAX) NULL,
        NewValue          NVARCHAR(MAX) NULL,
        HospitalId        INT           NULL,
        HospitalName      NVARCHAR(200) NULL,
        UserId            INT           NULL,
        -- Name at the time of the event, so the record still reads correctly after the account changes or goes.
        UserDisplayName   NVARCHAR(100) NULL,
        Detail            NVARCHAR(400) NULL,
        EventAt           DATETIME2(3)  NOT NULL CONSTRAINT DF_PatientAuditLog_EventAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_PatientAuditLog_Patient ON dbo.PatientAuditLog (InternalPatientId, EventAt, AuditId);
    PRINT 'Created table dbo.PatientAuditLog';
END
GO

/* ---------- Patients: registered / updated (per field) / deleted ---------- */

CREATE OR ALTER TRIGGER dbo.TR_Patients_Audit
ON dbo.Patients
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    -- Skips the PatientId fill-in that TR_Patients_EventQueue makes on insert.
    IF TRIGGER_NESTLEVEL() > 1 RETURN;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF @HasInserted = 0
    BEGIN
        INSERT INTO dbo.PatientAuditLog (InternalPatientId, PatientId, EventType, UserId, UserDisplayName, Detail)
        SELECT d.InternalPatientId, d.PatientId, 'DELETED', @SessionUserId, u.DisplayName,
               LEFT(CONCAT(N'Patient record deleted (', d.LastName, N', ', d.FirstName, N')'), 400)
        FROM deleted d
        LEFT JOIN dbo.Users u ON u.UserId = @SessionUserId;
        RETURN;
    END

    DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;

    -- Each row as JSON, so every column is compared without listing them here.
    DECLARE @Sets TABLE
    (
        InternalPatientId BIGINT PRIMARY KEY,
        ChangeSetId       UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
        PatientId         NVARCHAR(64),
        IssuerOfPatientId NVARCHAR(64),
        UserId            INT,
        NewJson           NVARCHAR(MAX),
        OldJson           NVARCHAR(MAX)
    );
    INSERT INTO @Sets (InternalPatientId, PatientId, IssuerOfPatientId, UserId, NewJson, OldJson)
    SELECT i.InternalPatientId, p.PatientId, i.IssuerOfPatientId,
           COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId),
           (SELECT * FROM inserted x WHERE x.InternalPatientId = i.InternalPatientId
            FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES),
           (SELECT * FROM deleted x WHERE x.InternalPatientId = i.InternalPatientId
            FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)
    FROM inserted i
    JOIN dbo.Patients p ON p.InternalPatientId = i.InternalPatientId;

    IF @HasDeleted = 0
    BEGIN
        INSERT INTO dbo.PatientAuditLog (ChangeSetId, InternalPatientId, PatientId, EventType, HospitalId, HospitalName, UserId, UserDisplayName, Detail)
        SELECT s.ChangeSetId, s.InternalPatientId, s.PatientId, 'REGISTERED', h.HospitalId, h.HospitalName, s.UserId, u.DisplayName,
               CASE WHEN h.HospitalName IS NULL THEN N'Patient registered' ELSE LEFT(CONCAT(N'Patient registered at ', h.HospitalName), 400) END
        FROM @Sets s
        LEFT JOIN dbo.Hospitals h ON h.IssuerOfPatientId = s.IssuerOfPatientId
        LEFT JOIN dbo.Users u ON u.UserId = s.UserId;
    END

    INSERT INTO dbo.PatientAuditLog (ChangeSetId, InternalPatientId, PatientId, EventType, FieldName, OldValue, NewValue, UserId, UserDisplayName)
    SELECT s.ChangeSetId, s.InternalPatientId, s.PatientId,
           CASE WHEN @HasDeleted = 1 THEN 'UPDATED' ELSE 'REGISTERED' END,
           n.[key], o.value, n.value, s.UserId, u.DisplayName
    FROM @Sets s
    CROSS APPLY OPENJSON(s.NewJson) n
    OUTER APPLY (SELECT TOP (1) value FROM OPENJSON(s.OldJson) WHERE [key] = n.[key]) o
    LEFT JOIN dbo.Users u ON u.UserId = s.UserId
    WHERE n.[key] NOT IN (N'InternalPatientId', N'RowVer', N'CreatedAt', N'UpdatedAt', N'LASTUPDATEUSERID')
      -- On registration: only the values entered (the hospital and generated ids are on the entry itself).
      AND (@HasDeleted = 1 OR (n.value IS NOT NULL AND n.[key] NOT IN (N'PatientId', N'IssuerOfPatientId')
                               AND NOT (n.[key] = N'InterpreterRequired' AND n.value = N'false')))
      -- Binary comparison: a change of letter case is a change.
      AND EXISTS (SELECT n.value COLLATE Latin1_General_BIN2 EXCEPT SELECT o.value COLLATE Latin1_General_BIN2)
    ORDER BY s.InternalPatientId;
END
GO

-- After TR_Patients_EventQueue, so a new patient's generated PatientId is already in place.
EXEC sys.sp_settriggerorder @triggername = N'dbo.TR_Patients_Audit', @order = N'Last', @stmttype = N'INSERT';
EXEC sys.sp_settriggerorder @triggername = N'dbo.TR_Patients_Audit', @order = N'Last', @stmttype = N'UPDATE';
EXEC sys.sp_settriggerorder @triggername = N'dbo.TR_Patients_Audit', @order = N'Last', @stmttype = N'DELETE';
GO

/* ---------- Visits recorded at another hospital ---------- */

CREATE OR ALTER TRIGGER dbo.TR_PatientHospitals_Audit
ON dbo.PatientHospitals
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    -- Links made by the Patients trigger are part of registration (or of an issuer change, logged as a field).
    IF TRIGGER_NESTLEVEL() > 1 RETURN;

    INSERT INTO dbo.PatientAuditLog (InternalPatientId, PatientId, EventType, HospitalId, HospitalName, UserId, UserDisplayName, Detail, EventAt)
    SELECT i.InternalPatientId, p.PatientId, 'HOSPITAL_LINKED', h.HospitalId, h.HospitalName, i.LinkedBy, u.DisplayName,
           LEFT(CONCAT(N'Visit recorded at ', h.HospitalName), 400), i.LinkedAt
    FROM inserted i
    JOIN dbo.Patients p ON p.InternalPatientId = i.InternalPatientId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = i.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = i.LinkedBy
    -- The hospital a patient is registered at is linked in the same transaction as the registration.
    WHERE h.IssuerOfPatientId IS NULL OR h.IssuerOfPatientId <> p.IssuerOfPatientId;
END
GO

/* ---------- One-time history for patients that existed before the audit log ---------- */

IF NOT EXISTS (SELECT 1 FROM dbo.PatientAuditLog)
BEGIN
    INSERT INTO dbo.PatientAuditLog (InternalPatientId, PatientId, EventType, HospitalId, HospitalName, UserId, UserDisplayName, Detail, EventAt)
    SELECT e.INTERNALPATIENTID, p.PatientId,
           CASE e.MESSAGE_EVENT WHEN 'A04' THEN 'REGISTERED' WHEN 'A08' THEN 'UPDATED' ELSE 'DELETED' END,
           CASE WHEN e.MESSAGE_EVENT = 'A04' THEN h.HospitalId END,
           CASE WHEN e.MESSAGE_EVENT = 'A04' THEN h.HospitalName END,
           e.LASTUPDATEUSERID, u.DisplayName,
           CASE e.MESSAGE_EVENT
               WHEN 'A04' THEN N'Patient registered (from event history; the values entered were not recorded)'
               WHEN 'A08' THEN N'Patient details updated (from event history; the changed fields were not recorded)'
               ELSE N'Patient record deleted (from event history)'
           END,
           e.EVENT_TIME
    FROM dbo.EVENT_QUEUE e
    LEFT JOIN dbo.Patients p ON p.InternalPatientId = e.INTERNALPATIENTID
    LEFT JOIN dbo.Hospitals h ON h.IssuerOfPatientId = p.IssuerOfPatientId
    LEFT JOIN dbo.Users u ON u.UserId = e.LASTUPDATEUSERID
    WHERE e.MESSAGE_TYPE = 'ADT' AND e.MESSAGE_EVENT IN ('A04', 'A08', 'A23') AND e.INTERNALPATIENTID IS NOT NULL;

    INSERT INTO dbo.PatientAuditLog (InternalPatientId, PatientId, EventType, HospitalId, HospitalName, UserId, UserDisplayName, Detail, EventAt)
    SELECT ph.InternalPatientId, p.PatientId, 'HOSPITAL_LINKED', h.HospitalId, h.HospitalName, ph.LinkedBy, u.DisplayName,
           LEFT(CONCAT(N'Visit recorded at ', h.HospitalName), 400), ph.LinkedAt
    FROM dbo.PatientHospitals ph
    JOIN dbo.Patients p ON p.InternalPatientId = ph.InternalPatientId
    JOIN dbo.Hospitals h ON h.HospitalId = ph.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = ph.LinkedBy
    WHERE h.IssuerOfPatientId <> p.IssuerOfPatientId;

    INSERT INTO dbo.PatientAuditLog (InternalPatientId, PatientId, EventType, HospitalId, HospitalName, UserId, UserDisplayName, Detail, EventAt)
    SELECT d.InternalPatientId, p.PatientId, 'DOCUMENT_ADDED', h.HospitalId, h.HospitalName, d.UploadedBy, u.DisplayName,
           LEFT(CONCAT(N'Document added: ', d.DocumentTitle, N' (', d.DocumentType, N')'), 400), d.UploadedAt
    FROM dbo.PatientDocuments d
    JOIN dbo.Patients p ON p.InternalPatientId = d.InternalPatientId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = d.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = d.UploadedBy;

    PRINT 'Added audit history for existing patients from EVENT_QUEUE, hospital links and documents';
END
GO

/* ---------- Privilege to read the log ---------- */

IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'PATIENTS_AUDIT')
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('PATIENTS_AUDIT', N'Can view patient audit log', N'Patients',
            N'See who registered, opened and changed a patient record, and what was changed.', 35);
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, 'PATIENTS_AUDIT'
FROM dbo.Roles r
WHERE r.RoleCode = N'ADMIN'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = 'PATIENTS_AUDIT');
GO

GRANT SELECT, INSERT ON dbo.PatientAuditLog TO [$(APP_LOGIN)];
GO

PRINT 'Patient audit log is in place';
GO

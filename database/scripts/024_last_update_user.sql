-- HScale: LASTUPDATEUSER (user name) next to every LASTUPDATEUSERID (idempotent).
--   * LASTUPDATEUSER holds dbo.Users.Username of LASTUPDATEUSERID. A trigger per table keeps it in step, so rows
--     written by the app, the interface engine or plain SQL are all covered.
--   * A statement may set LASTUPDATEUSER on its own (e.g. an interface writing N'RIS'). The name is kept, and a
--     LASTUPDATEUSERID left over from an earlier change is cleared, since that user did not make this change.
--   * LASTUPDATEUSERID set to NULL (e.g. when that user account is deleted) keeps the name as history.
--   * EVENT_QUEUE.LASTUPDATEUSER: the acting user's user name, or the name alone when a change set only LASTUPDATEUSER.
--   * Writing only LASTUPDATEUSER / LASTUPDATEUSERID / UpdatedAt never produces an EVENT_QUEUE row or audit entry.
--   * A new table with LASTUPDATEUSERID: EXEC dbo.usp_Schema_TrackLastUpdateUser N'<table>' in its script.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* ---------- Columns ---------- */

DECLARE @Table SYSNAME, @Sql NVARCHAR(MAX);
DECLARE tables CURSOR LOCAL FAST_FORWARD FOR
    SELECT t.name FROM sys.tables t
    WHERE t.schema_id = SCHEMA_ID(N'dbo') AND COL_LENGTH(N'dbo.' + QUOTENAME(t.name), N'LASTUPDATEUSERID') IS NOT NULL
      AND COL_LENGTH(N'dbo.' + QUOTENAME(t.name), N'LASTUPDATEUSER') IS NULL;
OPEN tables;
FETCH NEXT FROM tables INTO @Table;
WHILE @@FETCH_STATUS = 0
BEGIN
    SET @Sql = N'ALTER TABLE dbo.' + QUOTENAME(@Table) + N' ADD LASTUPDATEUSER NVARCHAR(100) NULL;';
    EXEC sys.sp_executesql @Sql;
    PRINT CONCAT('Added column dbo.', @Table, '.LASTUPDATEUSER');
    FETCH NEXT FROM tables INTO @Table;
END
CLOSE tables;
DEALLOCATE tables;
GO

-- Audit logs: the user name, so an entry made by a name alone (no user id) still says who.
IF COL_LENGTH(N'dbo.PatientAuditLog', N'UserName') IS NULL
BEGIN
    ALTER TABLE dbo.PatientAuditLog ADD UserName NVARCHAR(100) NULL;
    PRINT 'Added column dbo.PatientAuditLog.UserName';
END
GO

/* ---------- Event and audit triggers: ignore name-only writes, carry a name-only actor ---------- */

-- Replaces the trigger from 006_event_queue.sql.
CREATE OR ALTER TRIGGER dbo.TR_Users_EventQueue
ON dbo.Users
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    IF @HasInserted = 1 AND @HasDeleted = 1
       AND NOT EXISTS
       (
           SELECT 1
           FROM sys.columns c
           WHERE c.object_id = OBJECT_ID(N'dbo.Users')
             -- sign-in bookkeeping and credentials are not staff master-file data
             AND c.name NOT IN (N'LastLoginAt', N'PreviousLoginAt', N'FailedLoginCount', N'LockoutUntil',
                                N'UpdatedAt', N'LASTUPDATEUSERID', N'LASTUPDATEUSER',
                                N'PasswordHash', N'MustChangePassword', N'PasswordChangedAt')
             -- rowversion and computed columns are reported as updated by every UPDATE
             AND c.is_computed = 0
             AND TYPE_NAME(c.system_type_id) <> N'timestamp'
             AND CAST(SUBSTRING(COLUMNS_UPDATED(), (c.column_id - 1) / 8 + 1, 1) AS INT)
                 & POWER(2, (c.column_id - 1) % 8) <> 0
       )
        RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF @HasInserted = 1
    BEGIN
        DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;
        DECLARE @NameColumnSet  BIT = CASE WHEN UPDATE(LASTUPDATEUSER) THEN 1 ELSE 0 END;

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALUSERID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'MFN', 'M02', i.UserId, a.ActorId,
               COALESCE(au.Username, CASE WHEN a.ActorId IS NULL AND @NameColumnSet = 1 THEN i.LASTUPDATEUSER END),
               CASE WHEN @HasDeleted = 1 THEN 'UPDATED' ELSE 'INSERTED' END
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
        ORDER BY i.UserId;
    END
    ELSE
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALUSERID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'MFN', 'M02', d.UserId, @SessionUserId, (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
        FROM deleted d
        ORDER BY d.UserId;
    END
END
GO

-- Replaces the trigger from 016_patients.sql.
CREATE OR ALTER TRIGGER dbo.TR_Patients_EventQueue
ON dbo.Patients
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    -- The PatientId fill-in below updates dbo.Patients; never treat that as a second event.
    IF TRIGGER_NESTLEVEL(@@PROCID) > 1 RETURN;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF @HasInserted = 1 AND @HasDeleted = 0
    BEGIN
        UPDATE p
        SET PatientId = CONCAT(p.IssuerOfPatientId, p.InternalPatientId)
        FROM dbo.Patients p
        JOIN inserted i ON i.InternalPatientId = p.InternalPatientId
        WHERE p.PatientId LIKE N'~AUTO~%';

        INSERT INTO dbo.PatientHospitals (InternalPatientId, HospitalId, LinkedBy)
        SELECT i.InternalPatientId, h.HospitalId, COALESCE(i.LASTUPDATEUSERID, @SessionUserId)
        FROM inserted i
        JOIN dbo.Hospitals h ON h.IssuerOfPatientId = i.IssuerOfPatientId
        WHERE NOT EXISTS (SELECT 1 FROM dbo.PatientHospitals ph WHERE ph.InternalPatientId = i.InternalPatientId AND ph.HospitalId = h.HospitalId);

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ADT', 'A04', i.InternalPatientId, a.ActorId, COALESCE(au.Username, CASE WHEN a.ActorId IS NULL THEN i.LASTUPDATEUSER END), 'INSERTED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
        ORDER BY i.InternalPatientId;
        RETURN;
    END

    IF @HasInserted = 1 AND @HasDeleted = 1
    BEGIN
        IF NOT EXISTS
        (
            SELECT 1
            FROM sys.columns c
            WHERE c.object_id = OBJECT_ID(N'dbo.Patients')
              AND c.name NOT IN (N'UpdatedAt', N'LASTUPDATEUSERID', N'LASTUPDATEUSER')
              AND c.is_computed = 0
              AND TYPE_NAME(c.system_type_id) <> N'timestamp'
              AND CAST(SUBSTRING(COLUMNS_UPDATED(), (c.column_id - 1) / 8 + 1, 1) AS INT)
                  & POWER(2, (c.column_id - 1) % 8) <> 0
        )
            RETURN;

        DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;
        DECLARE @NameColumnSet  BIT = CASE WHEN UPDATE(LASTUPDATEUSER) THEN 1 ELSE 0 END;

        -- A changed issuer also makes the patient visible at that issuer's hospital.
        INSERT INTO dbo.PatientHospitals (InternalPatientId, HospitalId, LinkedBy)
        SELECT i.InternalPatientId, h.HospitalId, @SessionUserId
        FROM inserted i
        JOIN dbo.Hospitals h ON h.IssuerOfPatientId = i.IssuerOfPatientId
        WHERE NOT EXISTS (SELECT 1 FROM dbo.PatientHospitals ph WHERE ph.InternalPatientId = i.InternalPatientId AND ph.HospitalId = h.HospitalId);

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ADT', 'A08', i.InternalPatientId, a.ActorId,
               COALESCE(au.Username, CASE WHEN a.ActorId IS NULL AND @NameColumnSet = 1 THEN i.LASTUPDATEUSER END), 'UPDATED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
        ORDER BY i.InternalPatientId;
        RETURN;
    END

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'ADT', 'A23', d.InternalPatientId, @SessionUserId, (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
    FROM deleted d
    ORDER BY d.InternalPatientId;
END
GO

-- Replaces the trigger from 021_orders_event_queue.sql.
CREATE OR ALTER TRIGGER dbo.TR_Orders_EventQueue
ON dbo.Orders
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF @HasInserted = 1 AND @HasDeleted = 0
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORM', 'O01', i.InternalPatientId, i.InternalOrderId, a.ActorId, COALESCE(au.Username, CASE WHEN a.ActorId IS NULL THEN i.LASTUPDATEUSER END), 'INSERTED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, i.CreatedBy, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
        ORDER BY i.InternalOrderId;
        RETURN;
    END

    IF @HasInserted = 1 AND @HasDeleted = 1
    BEGIN
        IF NOT EXISTS
        (
            SELECT 1
            FROM sys.columns c
            WHERE c.object_id = OBJECT_ID(N'dbo.Orders')
              AND c.name NOT IN (N'UpdatedAt', N'LASTUPDATEUSERID', N'LASTUPDATEUSER')
              AND c.is_computed = 0
              AND TYPE_NAME(c.system_type_id) <> N'timestamp'
              AND CAST(SUBSTRING(COLUMNS_UPDATED(), (c.column_id - 1) / 8 + 1, 1) AS INT)
                  & POWER(2, (c.column_id - 1) % 8) <> 0
        )
            RETURN;

        DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;
        DECLARE @NameColumnSet  BIT = CASE WHEN UPDATE(LASTUPDATEUSER) THEN 1 ELSE 0 END;

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORM', 'O01', i.InternalPatientId, i.InternalOrderId, a.ActorId,
               COALESCE(au.Username, CASE WHEN a.ActorId IS NULL AND @NameColumnSet = 1 THEN i.LASTUPDATEUSER END), 'UPDATED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
        ORDER BY i.InternalOrderId;
        RETURN;
    END

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'ORM', 'O01', d.InternalPatientId, d.InternalOrderId, @SessionUserId, (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
    FROM deleted d
    ORDER BY d.InternalOrderId;
END
GO

-- Replaces the trigger from 017_patient_audit_log.sql.
CREATE OR ALTER TRIGGER dbo.TR_Patients_Audit
ON dbo.Patients
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    -- Skips the PatientId fill-in by TR_Patients_EventQueue and the LASTUPDATEUSER fill-in.
    IF TRIGGER_NESTLEVEL() > 1 RETURN;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF @HasInserted = 0
    BEGIN
        INSERT INTO dbo.PatientAuditLog (InternalPatientId, PatientId, EventType, UserId, UserDisplayName, UserName, Detail)
        SELECT d.InternalPatientId, d.PatientId, 'DELETED', @SessionUserId, u.DisplayName, u.Username,
               LEFT(CONCAT(N'Patient record deleted (', d.LastName, N', ', d.FirstName, N')'), 400)
        FROM deleted d
        LEFT JOIN dbo.Users u ON u.UserId = @SessionUserId;
        RETURN;
    END

    DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;
    DECLARE @NameColumnSet  BIT = CASE WHEN UPDATE(LASTUPDATEUSER) THEN 1 ELSE 0 END;

    -- Each row as JSON, so every column is compared without listing them here.
    DECLARE @Sets TABLE
    (
        InternalPatientId BIGINT PRIMARY KEY,
        ChangeSetId       UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
        PatientId         NVARCHAR(64),
        IssuerOfPatientId NVARCHAR(64),
        UserId            INT,
        UserName          NVARCHAR(100),
        NewJson           NVARCHAR(MAX),
        OldJson           NVARCHAR(MAX)
    );
    INSERT INTO @Sets (InternalPatientId, PatientId, IssuerOfPatientId, UserId, UserName, NewJson, OldJson)
    SELECT i.InternalPatientId, p.PatientId, i.IssuerOfPatientId, a.ActorId,
           CASE WHEN a.ActorId IS NULL AND @NameColumnSet = 1 THEN i.LASTUPDATEUSER END,
           (SELECT * FROM inserted x WHERE x.InternalPatientId = i.InternalPatientId
            FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES),
           (SELECT * FROM deleted x WHERE x.InternalPatientId = i.InternalPatientId
            FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)
    FROM inserted i
    JOIN dbo.Patients p ON p.InternalPatientId = i.InternalPatientId
    CROSS APPLY (SELECT COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId) AS ActorId) a;

    IF @HasDeleted = 0
    BEGIN
        INSERT INTO dbo.PatientAuditLog (ChangeSetId, InternalPatientId, PatientId, EventType, HospitalId, HospitalName, UserId, UserDisplayName, UserName, Detail)
        SELECT s.ChangeSetId, s.InternalPatientId, s.PatientId, 'REGISTERED', h.HospitalId, h.HospitalName, s.UserId, u.DisplayName,
               COALESCE(u.Username, s.UserName),
               CASE WHEN h.HospitalName IS NULL THEN N'Patient registered' ELSE LEFT(CONCAT(N'Patient registered at ', h.HospitalName), 400) END
        FROM @Sets s
        LEFT JOIN dbo.Hospitals h ON h.IssuerOfPatientId = s.IssuerOfPatientId
        LEFT JOIN dbo.Users u ON u.UserId = s.UserId;
    END

    INSERT INTO dbo.PatientAuditLog (ChangeSetId, InternalPatientId, PatientId, EventType, FieldName, OldValue, NewValue, UserId, UserDisplayName, UserName)
    SELECT s.ChangeSetId, s.InternalPatientId, s.PatientId,
           CASE WHEN @HasDeleted = 1 THEN 'UPDATED' ELSE 'REGISTERED' END,
           n.[key], o.value, n.value, s.UserId, u.DisplayName, COALESCE(u.Username, s.UserName)
    FROM @Sets s
    CROSS APPLY OPENJSON(s.NewJson) n
    OUTER APPLY (SELECT TOP (1) value FROM OPENJSON(s.OldJson) WHERE [key] = n.[key]) o
    LEFT JOIN dbo.Users u ON u.UserId = s.UserId
    WHERE n.[key] NOT IN (N'InternalPatientId', N'RowVer', N'CreatedAt', N'UpdatedAt', N'LASTUPDATEUSERID', N'LASTUPDATEUSER')
      -- On registration: only the values entered (the hospital and generated ids are on the entry itself).
      AND (@HasDeleted = 1 OR (n.value IS NOT NULL AND n.[key] NOT IN (N'PatientId', N'IssuerOfPatientId')
                               AND NOT (n.[key] = N'InterpreterRequired' AND n.value = N'false')))
      -- Binary comparison: a change of letter case is a change.
      AND EXISTS (SELECT n.value COLLATE Latin1_General_BIN2 EXCEPT SELECT o.value COLLATE Latin1_General_BIN2)
    ORDER BY s.InternalPatientId;
END
GO

EXEC sys.sp_settriggerorder @triggername = N'dbo.TR_Patients_Audit', @order = N'Last', @stmttype = N'INSERT';
EXEC sys.sp_settriggerorder @triggername = N'dbo.TR_Patients_Audit', @order = N'Last', @stmttype = N'UPDATE';
EXEC sys.sp_settriggerorder @triggername = N'dbo.TR_Patients_Audit', @order = N'Last', @stmttype = N'DELETE';
GO

-- Replaces the trigger from 017_patient_audit_log.sql.
CREATE OR ALTER TRIGGER dbo.TR_PatientHospitals_Audit
ON dbo.PatientHospitals
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    -- Links made by the Patients trigger are part of registration (or of an issuer change, logged as a field).
    IF TRIGGER_NESTLEVEL() > 1 RETURN;

    INSERT INTO dbo.PatientAuditLog (InternalPatientId, PatientId, EventType, HospitalId, HospitalName, UserId, UserDisplayName, UserName, Detail, EventAt)
    SELECT i.InternalPatientId, p.PatientId, 'HOSPITAL_LINKED', h.HospitalId, h.HospitalName, i.LinkedBy, u.DisplayName, u.Username,
           LEFT(CONCAT(N'Visit recorded at ', h.HospitalName), 400), i.LinkedAt
    FROM inserted i
    JOIN dbo.Patients p ON p.InternalPatientId = i.InternalPatientId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = i.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = i.LinkedBy
    -- The hospital a patient is registered at is linked in the same transaction as the registration.
    WHERE h.IssuerOfPatientId IS NULL OR h.IssuerOfPatientId <> p.IssuerOfPatientId;
END
GO

/* ---------- Keeping LASTUPDATEUSER in step ---------- */

/*
  Adds LASTUPDATEUSER to a dbo table that has LASTUPDATEUSERID, fills it for existing rows and creates the trigger
  TR_<table>_LastUpdateUser that keeps it in step. Safe to run again. The table needs a single-column primary key.
*/
CREATE OR ALTER PROCEDURE dbo.usp_Schema_TrackLastUpdateUser
    @Table SYSNAME
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @Object INT = OBJECT_ID(N'dbo.' + QUOTENAME(@Table), N'U');
    IF @Object IS NULL OR COL_LENGTH(N'dbo.' + QUOTENAME(@Table), N'LASTUPDATEUSERID') IS NULL
        THROW 51000, 'The table does not exist or has no LASTUPDATEUSERID column.', 1;

    DECLARE @Key SYSNAME, @KeyColumns INT;
    SELECT @KeyColumns = COUNT(*), @Key = MAX(c.name)
    FROM sys.indexes i
    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
    JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
    WHERE i.object_id = @Object AND i.is_primary_key = 1;
    IF @KeyColumns <> 1 THROW 51000, 'The table needs a single-column primary key.', 1;

    DECLARE @T NVARCHAR(300) = N'dbo.' + QUOTENAME(@Table);
    DECLARE @K NVARCHAR(300) = QUOTENAME(@Key);
    DECLARE @Sql NVARCHAR(MAX);

    IF COL_LENGTH(@T, N'LASTUPDATEUSER') IS NULL
    BEGIN
        SET @Sql = N'ALTER TABLE ' + @T + N' ADD LASTUPDATEUSER NVARCHAR(100) NULL;';
        EXEC sys.sp_executesql @Sql;
    END

    SET @Sql = N'UPDATE t SET LASTUPDATEUSER = u.Username FROM ' + @T + N' t JOIN dbo.Users u ON u.UserId = t.LASTUPDATEUSERID
                 WHERE t.LASTUPDATEUSER IS NULL;';
    EXEC sys.sp_executesql @Sql;

    SET @Sql = N'
CREATE OR ALTER TRIGGER dbo.' + QUOTENAME(N'TR_' + @Table + N'_LastUpdateUser') + N'
ON ' + @T + N'
AFTER INSERT, UPDATE
AS
BEGIN
    SET NOCOUNT ON;
    IF TRIGGER_NESTLEVEL(@@PROCID) > 1 OR NOT EXISTS (SELECT 1 FROM inserted) RETURN;

    IF UPDATE(LASTUPDATEUSERID)
        -- The id was written (every INSERT counts): the name follows it. An id set to NULL keeps the name.
        UPDATE t SET LASTUPDATEUSER = u.Username
        FROM ' + @T + N' t
        JOIN inserted i ON i.' + @K + N' = t.' + @K + N'
        JOIN dbo.Users u ON u.UserId = i.LASTUPDATEUSERID
        WHERE t.LASTUPDATEUSER IS NULL OR t.LASTUPDATEUSER <> u.Username COLLATE Latin1_General_BIN2;
    ELSE IF UPDATE(LASTUPDATEUSER)
        -- Only the name was written: a different name clears the old id; clearing the name restores it from the id.
        UPDATE t
        SET LASTUPDATEUSERID = CASE WHEN i.LASTUPDATEUSER IS NULL THEN t.LASTUPDATEUSERID END,
            LASTUPDATEUSER   = CASE WHEN i.LASTUPDATEUSER IS NULL THEN u.Username ELSE t.LASTUPDATEUSER END
        FROM ' + @T + N' t
        JOIN inserted i ON i.' + @K + N' = t.' + @K + N'
        LEFT JOIN dbo.Users u ON u.UserId = t.LASTUPDATEUSERID
        WHERE t.LASTUPDATEUSERID IS NOT NULL
          AND (i.LASTUPDATEUSER IS NULL OR u.Username IS NULL OR u.Username <> i.LASTUPDATEUSER COLLATE Latin1_General_BIN2);
END';
    EXEC sys.sp_executesql @Sql;
END
GO

-- EVENT_QUEUE gets no trigger: the interface engine polls it, and a trigger would make any OUTPUT-without-INTO
-- statement it runs there fail. The event triggers above fill its LASTUPDATEUSER instead.
DECLARE @Table SYSNAME;
DECLARE tables CURSOR LOCAL FAST_FORWARD FOR
    SELECT t.name FROM sys.tables t
    WHERE t.schema_id = SCHEMA_ID(N'dbo') AND COL_LENGTH(N'dbo.' + QUOTENAME(t.name), N'LASTUPDATEUSERID') IS NOT NULL
      AND t.name <> N'EVENT_QUEUE'
    ORDER BY t.name;
OPEN tables;
FETCH NEXT FROM tables INTO @Table;
WHILE @@FETCH_STATUS = 0
BEGIN
    EXEC dbo.usp_Schema_TrackLastUpdateUser @Table = @Table;
    PRINT CONCAT('dbo.', @Table, '.LASTUPDATEUSER is kept in step with LASTUPDATEUSERID');
    FETCH NEXT FROM tables INTO @Table;
END
CLOSE tables;
DEALLOCATE tables;
GO

IF OBJECT_ID(N'dbo.TR_EVENT_QUEUE_LastUpdateUser', N'TR') IS NOT NULL
    DROP TRIGGER dbo.TR_EVENT_QUEUE_LastUpdateUser;
GO

UPDATE e SET LASTUPDATEUSER = u.Username
FROM dbo.EVENT_QUEUE e
JOIN dbo.Users u ON u.UserId = e.LASTUPDATEUSERID
WHERE e.LASTUPDATEUSER IS NULL;
GO

UPDATE a SET UserName = u.Username
FROM dbo.PatientAuditLog a
JOIN dbo.Users u ON u.UserId = a.UserId
WHERE a.UserName IS NULL;
GO

PRINT 'LASTUPDATEUSER is in place';
GO

-- HScale: encounters / visits (idempotent).
--   * dbo.Visits: one row per patient visit to a hospital. VisitNumber is generated (V5000001, ...) and is unique per
--     hospital. Height is in centimetres, Weight in kilograms, BP is "systolic/diastolic" in mmHg.
--     PatientClass uses the HL7 PV1-2 codes: I inpatient, O outpatient, E emergency, P preadmit, R recurring,
--     B obstetrics, C commercial account, N not applicable, U unknown.
--   * dbo.Orders.InternalVisitId: the visit an order belongs to. Several orders can share one visit. The visit must be
--     the same patient's and the same hospital's (composite foreign key). Orders written before this script keep NULL.
--   * dbo.EVENT_QUEUE.INTERNALVISITID references the visit. A visit that is deleted (its patient was deleted) sets
--     the column to NULL on its queued events instead of blocking the delete, so DELETED events still survive.
--   * TR_Orders_EventQueue now carries INTERNALVISITID; TR_Orders_Audit logs the visit by its number.
--   * Changing a visit's details writes ORM^O01 UPDATED and a study audit entry for every order in the visit.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.VisitNumberSeq', N'SO') IS NULL
BEGIN
    CREATE SEQUENCE dbo.VisitNumberSeq AS BIGINT START WITH 5000001 INCREMENT BY 1 NO CYCLE;
    PRINT 'Created sequence dbo.VisitNumberSeq';
END
GO

/* ---------- Visits ---------- */

IF OBJECT_ID(N'dbo.Visits', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Visits
    (
        InternalVisitId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Visits PRIMARY KEY,
        HospitalId        INT            NOT NULL CONSTRAINT FK_Visits_Hospitals REFERENCES dbo.Hospitals (HospitalId),
        InternalPatientId BIGINT         NOT NULL CONSTRAINT FK_Visits_Patients REFERENCES dbo.Patients (InternalPatientId) ON DELETE CASCADE,
        VisitNumber       NVARCHAR(20)   NOT NULL
                          CONSTRAINT DF_Visits_VisitNumber DEFAULT (CONCAT(N'V', NEXT VALUE FOR dbo.VisitNumberSeq)),
        VisitDescription  NVARCHAR(400)  NULL,
        VisitDateTime     DATETIME2(0)   NOT NULL CONSTRAINT DF_Visits_VisitDateTime DEFAULT SYSUTCDATETIME(),
        Height            DECIMAL(5,1)   NULL CONSTRAINT CK_Visits_Height CHECK (Height > 0 AND Height <= 300),
        Weight            DECIMAL(5,1)   NULL CONSTRAINT CK_Visits_Weight CHECK (Weight > 0 AND Weight <= 700),
        BP                NVARCHAR(20)   NULL CONSTRAINT CK_Visits_BP CHECK (BP LIKE N'%[0-9]/[0-9]%' AND BP NOT LIKE N'%[^0-9/]%'),
        PatientClass      CHAR(1)        NULL CONSTRAINT CK_Visits_PatientClass CHECK (PatientClass IN ('I', 'O', 'E', 'P', 'R', 'B', 'C', 'N', 'U')),
        CreatedAt         DATETIME2(3)   NOT NULL CONSTRAINT DF_Visits_CreatedAt DEFAULT SYSUTCDATETIME(),
        CreatedBy         INT            NULL,
        UpdatedAt         DATETIME2(3)   NOT NULL CONSTRAINT DF_Visits_UpdatedAt DEFAULT SYSUTCDATETIME(),
        -- No foreign key: the id is kept as history even after that user account is deleted.
        LASTUPDATEUSERID  INT            NULL,
        LASTUPDATEUSER    NVARCHAR(100)  NULL,
        RowVer            ROWVERSION     NOT NULL
    );
    CREATE UNIQUE INDEX UX_Visits_Hospital_Number ON dbo.Visits (HospitalId, VisitNumber);
    -- Target of the composite foreign key from dbo.Orders: a visit is only usable for its own patient and hospital.
    CREATE UNIQUE INDEX UX_Visits_Id_Hospital_Patient ON dbo.Visits (InternalVisitId, HospitalId, InternalPatientId);
    CREATE INDEX IX_Visits_Patient ON dbo.Visits (InternalPatientId, VisitDateTime DESC);
    PRINT 'Created table dbo.Visits';
END
GO

EXEC dbo.usp_Schema_TrackLastUpdateUser @Table = N'Visits';
GO

/* ---------- Orders and EVENT_QUEUE point at the visit ---------- */

IF COL_LENGTH(N'dbo.Orders', N'InternalVisitId') IS NULL
BEGIN
    ALTER TABLE dbo.Orders ADD InternalVisitId BIGINT NULL;
    PRINT 'Added column dbo.Orders.InternalVisitId';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_Orders_Visits' AND parent_object_id = OBJECT_ID(N'dbo.Orders'))
BEGIN
    ALTER TABLE dbo.Orders ADD CONSTRAINT FK_Orders_Visits FOREIGN KEY (InternalVisitId, HospitalId, InternalPatientId)
        REFERENCES dbo.Visits (InternalVisitId, HospitalId, InternalPatientId);
    PRINT 'Added foreign key FK_Orders_Visits';
END
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.Orders') AND name = N'IX_Orders_Visit')
    CREATE INDEX IX_Orders_Visit ON dbo.Orders (InternalVisitId);
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_EVENT_QUEUE_Visits' AND parent_object_id = OBJECT_ID(N'dbo.EVENT_QUEUE'))
BEGIN
    -- The column was never filled before this script, so there is nothing real to lose.
    UPDATE dbo.EVENT_QUEUE SET INTERNALVISITID = NULL
    WHERE INTERNALVISITID IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.Visits v WHERE v.InternalVisitId = EVENT_QUEUE.INTERNALVISITID);
    ALTER TABLE dbo.EVENT_QUEUE ADD CONSTRAINT FK_EVENT_QUEUE_Visits FOREIGN KEY (INTERNALVISITID)
        REFERENCES dbo.Visits (InternalVisitId) ON DELETE SET NULL;
    PRINT 'Added foreign key FK_EVENT_QUEUE_Visits';
END
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.EVENT_QUEUE') AND name = N'IX_EVENT_QUEUE_Visit')
    CREATE INDEX IX_EVENT_QUEUE_Visit ON dbo.EVENT_QUEUE (INTERNALVISITID);
GO

/* ---------- Order events carry the visit ---------- */

-- Replaces the trigger from 024_last_update_user.sql.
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
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORM', 'O01', i.InternalPatientId, i.InternalOrderId, i.InternalVisitId, a.ActorId, COALESCE(au.Username, CASE WHEN a.ActorId IS NULL THEN i.LASTUPDATEUSER END), 'INSERTED'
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

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORM', 'O01', i.InternalPatientId, i.InternalOrderId, i.InternalVisitId, a.ActorId,
               COALESCE(au.Username, CASE WHEN a.ActorId IS NULL AND @NameColumnSet = 1 THEN i.LASTUPDATEUSER END), 'UPDATED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
        ORDER BY i.InternalOrderId;
        RETURN;
    END

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'ORM', 'O01', d.InternalPatientId, d.InternalOrderId, d.InternalVisitId, @SessionUserId, (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
    FROM deleted d
    ORDER BY d.InternalOrderId;
END
GO

/* ---------- Order audit: the visit is logged by its number ---------- */

-- Replaces the trigger from 025_study_audit_log.sql.
CREATE OR ALTER TRIGGER dbo.TR_Orders_Audit
ON dbo.Orders
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    -- Skips the LASTUPDATEUSER fill-in made by TR_Orders_LastUpdateUser.
    IF TRIGGER_NESTLEVEL() > 1 RETURN;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF @HasInserted = 0
    BEGIN
        INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                       EventType, UserId, UserDisplayName, UserName, Detail)
        SELECT d.InternalOrderId, d.AccessionNumber, d.InternalPatientId, d.PatientId, d.HospitalId, h.HospitalName,
               'DELETED', @SessionUserId, u.DisplayName, u.Username,
               LEFT(CONCAT(N'Order deleted (', d.AccessionNumber, N')'), 400)
        FROM deleted d
        LEFT JOIN dbo.Hospitals h ON h.HospitalId = d.HospitalId
        LEFT JOIN dbo.Users u ON u.UserId = @SessionUserId;
        RETURN;
    END

    DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;
    DECLARE @NameColumnSet  BIT = CASE WHEN UPDATE(LASTUPDATEUSER) THEN 1 ELSE 0 END;

    DECLARE @Sets TABLE
    (
        InternalOrderId BIGINT PRIMARY KEY,
        ChangeSetId     UNIQUEIDENTIFIER NOT NULL DEFAULT NEWID(),
        UserId          INT,
        UserName        NVARCHAR(100),
        NewJson         NVARCHAR(MAX),
        OldJson         NVARCHAR(MAX)
    );
    INSERT INTO @Sets (InternalOrderId, UserId, UserName, NewJson, OldJson)
    SELECT i.InternalOrderId, a.ActorId,
           CASE WHEN a.ActorId IS NULL AND (@HasDeleted = 0 OR @NameColumnSet = 1) THEN i.LASTUPDATEUSER END,
           (SELECT * FROM inserted x WHERE x.InternalOrderId = i.InternalOrderId FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES),
           (SELECT * FROM deleted x WHERE x.InternalOrderId = i.InternalOrderId FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)
    FROM inserted i
    CROSS APPLY (SELECT COALESCE(CASE WHEN @HasDeleted = 0 THEN COALESCE(i.LASTUPDATEUSERID, i.CreatedBy)
                                      WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId) AS ActorId) a;

    DECLARE @Changes TABLE (InternalOrderId BIGINT, FieldName NVARCHAR(128), OldValue NVARCHAR(MAX), NewValue NVARCHAR(MAX));
    INSERT INTO @Changes
    SELECT s.InternalOrderId, n.[key], o.value, n.value
    FROM @Sets s
    CROSS APPLY OPENJSON(s.NewJson) n
    OUTER APPLY (SELECT TOP (1) value FROM OPENJSON(s.OldJson) WHERE [key] = n.[key]) o
    WHERE n.[key] NOT IN (N'InternalOrderId', N'HospitalId', N'InternalPatientId', N'RowVer', N'CreatedAt', N'CreatedBy',
                          N'UpdatedAt', N'LASTUPDATEUSERID', N'LASTUPDATEUSER')
      AND (@HasDeleted = 1 OR (n.value IS NOT NULL AND n.[key] NOT IN (N'PatientId', N'IssuerOfPatientId')
                               AND NOT (n.[key] = N'ChargePosted' AND n.value = N'false')))
      AND EXISTS (SELECT n.value COLLATE Latin1_General_BIN2 EXCEPT SELECT o.value COLLATE Latin1_General_BIN2);

    -- Id columns are logged as what a person reads (code / name / number), not the internal number.
    UPDATE c
    SET FieldName = m.Label, OldValue = m.OldText, NewValue = m.NewText
    FROM @Changes c
    JOIN inserted i ON i.InternalOrderId = c.InternalOrderId
    CROSS APPLY (
        SELECT N'Status', (SELECT StatusName FROM dbo.OrderStatuses WHERE OrderStatusId = TRY_CAST(c.OldValue AS INT)),
                          (SELECT StatusName FROM dbo.OrderStatuses WHERE OrderStatusId = TRY_CAST(c.NewValue AS INT))
        WHERE c.FieldName = N'OrderStatusId'
        UNION ALL
        SELECT N'Priority', (SELECT PriorityName FROM dbo.OrderPriorities WHERE OrderPriorityId = TRY_CAST(c.OldValue AS INT)),
                            (SELECT PriorityName FROM dbo.OrderPriorities WHERE OrderPriorityId = TRY_CAST(c.NewValue AS INT))
        WHERE c.FieldName = N'OrderPriorityId'
        UNION ALL
        SELECT N'Procedure', (SELECT CONCAT(Code, N' · ', Description) FROM dbo.ProcedureCodes WHERE ProcedureCodeId = TRY_CAST(c.OldValue AS INT)),
                             (SELECT CONCAT(Code, N' · ', Description) FROM dbo.ProcedureCodes WHERE ProcedureCodeId = TRY_CAST(c.NewValue AS INT))
        WHERE c.FieldName = N'ProcedureCodeId'
        UNION ALL
        SELECT N'Diagnosis', (SELECT CONCAT(Code, N' · ', Description) FROM dbo.DiagnosisCodes WHERE DiagnosisCodeId = TRY_CAST(c.OldValue AS INT)),
                             (SELECT CONCAT(Code, N' · ', Description) FROM dbo.DiagnosisCodes WHERE DiagnosisCodeId = TRY_CAST(c.NewValue AS INT))
        WHERE c.FieldName = N'DiagnosisCodeId'
        UNION ALL
        SELECT N'Visit', (SELECT VisitNumber FROM dbo.Visits WHERE InternalVisitId = TRY_CAST(c.OldValue AS BIGINT)),
                         (SELECT VisitNumber FROM dbo.Visits WHERE InternalVisitId = TRY_CAST(c.NewValue AS BIGINT))
        WHERE c.FieldName = N'InternalVisitId'
    ) m (Label, OldText, NewText);

    -- An update that changed nothing visible (e.g. only UpdatedAt / LASTUPDATEUSER) writes nothing.
    IF @HasDeleted = 1 AND NOT EXISTS (SELECT 1 FROM @Changes) RETURN;

    IF @HasDeleted = 0
        INSERT INTO dbo.StudyAuditLog (ChangeSetId, InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                       EventType, UserId, UserDisplayName, UserName, Detail)
        SELECT s.ChangeSetId, i.InternalOrderId, i.AccessionNumber, i.InternalPatientId, i.PatientId, i.HospitalId, h.HospitalName,
               'CREATED', s.UserId, u.DisplayName, COALESCE(u.Username, s.UserName),
               LEFT(CONCAT(N'Order placed at ', h.HospitalName), 400)
        FROM @Sets s
        JOIN inserted i ON i.InternalOrderId = s.InternalOrderId
        LEFT JOIN dbo.Hospitals h ON h.HospitalId = i.HospitalId
        LEFT JOIN dbo.Users u ON u.UserId = s.UserId;

    INSERT INTO dbo.StudyAuditLog (ChangeSetId, InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, FieldName, OldValue, NewValue, UserId, UserDisplayName, UserName)
    SELECT s.ChangeSetId, i.InternalOrderId, i.AccessionNumber, i.InternalPatientId, i.PatientId, i.HospitalId, h.HospitalName,
           CASE WHEN @HasDeleted = 1 THEN 'UPDATED' ELSE 'CREATED' END,
           c.FieldName, c.OldValue, c.NewValue, s.UserId, u.DisplayName, COALESCE(u.Username, s.UserName)
    FROM @Changes c
    JOIN @Sets s ON s.InternalOrderId = c.InternalOrderId
    JOIN inserted i ON i.InternalOrderId = c.InternalOrderId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = i.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = s.UserId
    ORDER BY i.InternalOrderId;
END
GO

/* ---------- Changing a visit is a change to each of its orders ---------- */

CREATE OR ALTER TRIGGER dbo.TR_Visits_Changes
ON dbo.Visits
AFTER UPDATE
AS
BEGIN
    SET NOCOUNT ON;
    -- Skips the LASTUPDATEUSER fill-in made by TR_Visits_LastUpdateUser.
    IF TRIGGER_NESTLEVEL() > 1 RETURN;
    IF NOT (UPDATE(VisitDescription) OR UPDATE(VisitDateTime) OR UPDATE(Height) OR UPDATE(Weight) OR UPDATE(BP) OR UPDATE(PatientClass)) RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);
    DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;

    DECLARE @Changes TABLE (InternalVisitId BIGINT, FieldName NVARCHAR(128), OldValue NVARCHAR(MAX), NewValue NVARCHAR(MAX), ActorId INT, ActorName NVARCHAR(100));
    INSERT INTO @Changes (InternalVisitId, FieldName, OldValue, NewValue, ActorId, ActorName)
    SELECT i.InternalVisitId, f.FieldName, f.OldV, f.NewV, a.ActorId, au.Username
    FROM inserted i
    JOIN deleted d ON d.InternalVisitId = i.InternalVisitId
    CROSS APPLY (SELECT COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId) AS ActorId) a
    LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
    CROSS APPLY (VALUES
        (N'Visit description', CAST(d.VisitDescription AS NVARCHAR(MAX)), CAST(i.VisitDescription AS NVARCHAR(MAX))),
        (N'Visit date',        CONVERT(NVARCHAR(30), d.VisitDateTime, 120), CONVERT(NVARCHAR(30), i.VisitDateTime, 120)),
        (N'Height (cm)',       CONVERT(NVARCHAR(30), d.Height), CONVERT(NVARCHAR(30), i.Height)),
        (N'Weight (kg)',       CONVERT(NVARCHAR(30), d.Weight), CONVERT(NVARCHAR(30), i.Weight)),
        (N'Blood pressure',    CAST(d.BP AS NVARCHAR(MAX)), CAST(i.BP AS NVARCHAR(MAX))),
        (N'Patient class',     CASE d.PatientClass WHEN 'I' THEN N'Inpatient' WHEN 'O' THEN N'Outpatient' WHEN 'E' THEN N'Emergency'
                                 WHEN 'P' THEN N'Preadmit' WHEN 'R' THEN N'Recurring' WHEN 'B' THEN N'Obstetrics'
                                 WHEN 'C' THEN N'Commercial account' WHEN 'N' THEN N'Not applicable' WHEN 'U' THEN N'Unknown' END,
                               CASE i.PatientClass WHEN 'I' THEN N'Inpatient' WHEN 'O' THEN N'Outpatient' WHEN 'E' THEN N'Emergency'
                                 WHEN 'P' THEN N'Preadmit' WHEN 'R' THEN N'Recurring' WHEN 'B' THEN N'Obstetrics'
                                 WHEN 'C' THEN N'Commercial account' WHEN 'N' THEN N'Not applicable' WHEN 'U' THEN N'Unknown' END)
    ) f (FieldName, OldV, NewV)
    WHERE EXISTS (SELECT f.OldV COLLATE Latin1_General_BIN2 EXCEPT SELECT f.NewV COLLATE Latin1_General_BIN2);

    IF NOT EXISTS (SELECT 1 FROM @Changes) RETURN;

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'ORM', 'O01', o.InternalPatientId, o.InternalOrderId, o.InternalVisitId, k.ActorId, k.ActorName, 'UPDATED'
    FROM (SELECT DISTINCT InternalVisitId, ActorId, ActorName FROM @Changes) k
    JOIN dbo.Orders o ON o.InternalVisitId = k.InternalVisitId
    ORDER BY o.InternalOrderId;

    INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, FieldName, OldValue, NewValue, UserId, UserDisplayName, UserName)
    SELECT o.InternalOrderId, o.AccessionNumber, o.InternalPatientId, o.PatientId, o.HospitalId, h.HospitalName,
           'UPDATED', c.FieldName, c.OldValue, c.NewValue, c.ActorId, u.DisplayName, c.ActorName
    FROM @Changes c
    JOIN dbo.Orders o ON o.InternalVisitId = c.InternalVisitId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = o.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = c.ActorId
    ORDER BY o.InternalOrderId;
END
GO

/*
  Opens a new visit for a patient and returns its id and number. For interfaces and SQL scripts that create orders
  directly: pass the returned InternalVisitId when inserting the order. The app writes the table itself.
  Result: OK | PATIENT_NOT_FOUND | HOSPITAL_NOT_FOUND.
*/
CREATE OR ALTER PROCEDURE dbo.usp_Visits_Open
    @HospitalId        INT,
    @InternalPatientId BIGINT,
    @VisitDescription  NVARCHAR(400) = NULL,
    @VisitDateTime     DATETIME2(0)  = NULL,
    @Height            DECIMAL(5,1)  = NULL,
    @Weight            DECIMAL(5,1)  = NULL,
    @BP                NVARCHAR(20)  = NULL,
    @PatientClass      CHAR(1)       = NULL,
    @LastUpdateUser    NVARCHAR(100) = NULL
AS
BEGIN
    SET NOCOUNT ON;
    IF NOT EXISTS (SELECT 1 FROM dbo.Hospitals WHERE HospitalId = @HospitalId)
    BEGIN
        SELECT 'HOSPITAL_NOT_FOUND' AS Result, CAST(NULL AS BIGINT) AS InternalVisitId, CAST(NULL AS NVARCHAR(20)) AS VisitNumber;
        RETURN;
    END
    IF NOT EXISTS (SELECT 1 FROM dbo.Patients WHERE InternalPatientId = @InternalPatientId)
    BEGIN
        SELECT 'PATIENT_NOT_FOUND' AS Result, CAST(NULL AS BIGINT) AS InternalVisitId, CAST(NULL AS NVARCHAR(20)) AS VisitNumber;
        RETURN;
    END

    DECLARE @New TABLE (InternalVisitId BIGINT, VisitNumber NVARCHAR(20));
    INSERT INTO dbo.Visits (HospitalId, InternalPatientId, VisitDescription, VisitDateTime, Height, Weight, BP, PatientClass, LASTUPDATEUSER)
    OUTPUT inserted.InternalVisitId, inserted.VisitNumber INTO @New
    VALUES (@HospitalId, @InternalPatientId, NULLIF(LTRIM(RTRIM(@VisitDescription)), N''), COALESCE(@VisitDateTime, SYSUTCDATETIME()),
            @Height, @Weight, NULLIF(LTRIM(RTRIM(@BP)), N''), @PatientClass, @LastUpdateUser);
    SELECT 'OK' AS Result, InternalVisitId, VisitNumber FROM @New;
END
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.Visits TO [$(APP_LOGIN)];
GRANT UPDATE ON OBJECT::dbo.VisitNumberSeq TO [$(APP_LOGIN)];
GRANT EXECUTE ON OBJECT::dbo.usp_Visits_Open TO [$(APP_LOGIN)];
GO

PRINT 'Visits are in place';
GO

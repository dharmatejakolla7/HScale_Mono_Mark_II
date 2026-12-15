-- HScale: study (order) audit log, the counterpart of the patient audit log (idempotent).
--   * dbo.StudyAuditLog is append-only for the app: it may read and insert, never update or delete.
--   * Orders created, changed (one row per field) and deleted, and results received, are written by triggers, so
--     changes made outside the app (interface engine, SQL) are recorded too. Views are written by the app.
--   * Who: UserId + UserDisplayName + UserName. A change made with only LASTUPDATEUSER set (no user id) records
--     that name alone.
--   * No foreign keys: the history must outlive the order, its patient and the user who acted.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.StudyAuditLog', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.StudyAuditLog
    (
        AuditId           BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_StudyAuditLog PRIMARY KEY,
        ChangeSetId       UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_StudyAuditLog_ChangeSetId DEFAULT NEWID(),
        InternalOrderId   BIGINT        NOT NULL,
        AccessionNumber   NVARCHAR(16)  NULL,
        InternalPatientId BIGINT        NULL,
        PatientId         NVARCHAR(64)  NULL,
        HospitalId        INT           NULL,
        HospitalName      NVARCHAR(200) NULL,
        EventType         VARCHAR(20)   NOT NULL
                          CONSTRAINT CK_StudyAuditLog_EventType CHECK (EventType IN
                              ('CREATED', 'UPDATED', 'DELETED', 'VIEWED', 'RESULT_RECEIVED', 'RESULT_VIEWED', 'AUDIT_VIEWED')),
        FieldName         NVARCHAR(128) NULL,
        OldValue          NVARCHAR(MAX) NULL,
        NewValue          NVARCHAR(MAX) NULL,
        UserId            INT           NULL,
        -- Name and user name at the time of the event, so the record still reads correctly after the account goes.
        UserDisplayName   NVARCHAR(100) NULL,
        UserName          NVARCHAR(100) NULL,
        Detail            NVARCHAR(400) NULL,
        EventAt           DATETIME2(3)  NOT NULL CONSTRAINT DF_StudyAuditLog_EventAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_StudyAuditLog_Order ON dbo.StudyAuditLog (InternalOrderId, EventAt, AuditId);
    PRINT 'Created table dbo.StudyAuditLog';
END
GO

/* ---------- Orders: created (with the values entered) / updated (per field) / deleted ---------- */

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

    -- Id columns are logged as what a person reads (code / name), not the internal number.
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

/* ---------- Results received (from the interface engine) ---------- */

CREATE OR ALTER TRIGGER dbo.TR_OrderResults_Audit
ON dbo.OrderResults
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, UserName, Detail, EventAt)
    SELECT i.InternalOrderId, i.AccessionNumber, i.InternalPatientId, o.PatientId, i.HospitalId, h.HospitalName,
           'RESULT_RECEIVED', COALESCE(i.SendingApplication, N'Interface'),
           LEFT(CONCAT(
               CASE i.ResultStatus WHEN 'F' THEN N'Final' WHEN 'C' THEN N'Corrected' WHEN 'P' THEN N'Preliminary'
                                   WHEN 'A' THEN N'Partial' WHEN 'X' THEN N'Cancelled'
                                   ELSE CAST(i.ResultStatus AS NVARCHAR(1)) COLLATE DATABASE_DEFAULT END,
               N' result received (', CASE i.ResultFormat WHEN 'PDF' THEN N'PDF' ELSE N'text' END, N')',
               CASE WHEN i.ResultTitle IS NOT NULL THEN N': ' + i.ResultTitle ELSE N'' END,
               CASE WHEN i.ResultingPhysician IS NOT NULL THEN N', reported by ' + i.ResultingPhysician ELSE N'' END,
               CASE WHEN i.SendingFacility IS NOT NULL THEN N' from ' + i.SendingFacility ELSE N'' END), 400),
           i.ReceivedAt
    FROM inserted i
    LEFT JOIN dbo.Orders o ON o.InternalOrderId = i.InternalOrderId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = i.HospitalId;
END
GO

/*
  Same as in 023_order_results.sql, plus: the status change it makes is attributed to the sending application
  (LASTUPDATEUSER, no user id), so the order, its ORM^O01 event and the study audit log all name it.
*/
CREATE OR ALTER PROCEDURE dbo.usp_OrderResults_Receive
    @InternalOrderId    BIGINT         = NULL,
    @AccessionNumber    NVARCHAR(16)   = NULL,
    @PatientId          NVARCHAR(64)   = NULL,
    @IssuerOfPatientId  NVARCHAR(64)   = NULL,
    @ResultStatus       CHAR(1)        = 'F',
    @ResultFormat       VARCHAR(10),
    @ResultText         NVARCHAR(MAX)  = NULL,
    @PdfBase64          VARCHAR(MAX)   = NULL,
    @ResultTitle        NVARCHAR(200)  = NULL,
    @ResultDateTime     DATETIMEOFFSET(0) = NULL,
    @ResultingPhysician NVARCHAR(200)  = NULL,
    @SendingApplication NVARCHAR(180)  = NULL,
    @SendingFacility    NVARCHAR(180)  = NULL,
    @MessageControlId   NVARCHAR(50)   = NULL,
    @UpdateOrderStatus  BIT            = 1
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @Result VARCHAR(20) = 'OK', @Message NVARCHAR(400) = NULL, @ResultId BIGINT = NULL, @OrderId BIGINT = NULL;
    DECLARE @Pdf VARBINARY(MAX) = NULL;
    DECLARE @Format VARCHAR(10) = UPPER(LTRIM(RTRIM(@ResultFormat)));
    DECLARE @Status CHAR(1) = UPPER(LTRIM(RTRIM(@ResultStatus)));

    SET @AccessionNumber    = NULLIF(LTRIM(RTRIM(@AccessionNumber)), N'');
    SET @PatientId          = NULLIF(LTRIM(RTRIM(@PatientId)), N'');
    SET @IssuerOfPatientId  = NULLIF(LTRIM(RTRIM(@IssuerOfPatientId)), N'');
    SET @SendingApplication = NULLIF(LTRIM(RTRIM(@SendingApplication)), N'');
    SET @MessageControlId   = NULLIF(LTRIM(RTRIM(@MessageControlId)), N'');
    SET @ResultTitle        = NULLIF(LTRIM(RTRIM(@ResultTitle)), N'');
    IF @ResultText IS NOT NULL AND LTRIM(RTRIM(REPLACE(REPLACE(@ResultText, CHAR(13), N''), CHAR(10), N''))) = N'' SET @ResultText = NULL;

    /* ---------- Validate the payload ---------- */

    IF @InternalOrderId IS NULL AND @AccessionNumber IS NULL
        SELECT @Result = 'INVALID', @Message = N'Neither an order id nor an accession number was given.';
    ELSE IF @Status IS NULL OR @Status NOT IN ('O', 'I', 'S', 'A', 'P', 'C', 'R', 'F', 'X', 'Y', 'Z')
        SELECT @Result = 'INVALID', @Message = CONCAT(N'Unknown result status "', @ResultStatus, N'".');
    ELSE IF @Format IS NULL OR @Format NOT IN ('TEXT', 'PDF')
        SELECT @Result = 'INVALID', @Message = N'ResultFormat must be TEXT or PDF.';
    ELSE IF @Format = 'TEXT' AND @ResultText IS NULL
        SELECT @Result = 'INVALID', @Message = N'A TEXT result has no text.';
    ELSE IF @Format = 'PDF'
    BEGIN
        DECLARE @Clean VARCHAR(MAX) = REPLACE(REPLACE(REPLACE(REPLACE(ISNULL(@PdfBase64, ''), CHAR(13), ''), CHAR(10), ''), ' ', ''), CHAR(9), '');
        IF @Clean = ''
            SELECT @Result = 'INVALID', @Message = N'A PDF result has no data.';
        ELSE
        BEGIN
            BEGIN TRY
                SET @Pdf = BASE64_DECODE(@Clean);
            END TRY
            BEGIN CATCH
                SET @Pdf = NULL;
            END CATCH
            IF @Pdf IS NULL
                SELECT @Result = 'INVALID', @Message = N'The PDF data is not valid base64.';
            ELSE IF SUBSTRING(@Pdf, 1, 5) <> 0x255044462D  -- "%PDF-"
                SELECT @Result = 'INVALID', @Message = N'The decoded data is not a PDF file.';
        END
    END

    IF @Result <> 'OK'
    BEGIN
        SELECT @Result AS Result, CAST(NULL AS BIGINT) AS InternalResultId, @InternalOrderId AS InternalOrderId, @Message AS Message;
        RETURN;
    END

    BEGIN TRY
        BEGIN TRAN;

        /* ---------- Repeat delivery of a message already stored ---------- */

        IF @SendingApplication IS NOT NULL AND @MessageControlId IS NOT NULL
        BEGIN
            SELECT TOP (1) @ResultId = InternalResultId, @OrderId = InternalOrderId
            FROM dbo.OrderResults WITH (UPDLOCK, HOLDLOCK)
            WHERE SendingApplication = @SendingApplication AND MessageControlId = @MessageControlId
            ORDER BY InternalResultId;
            IF @ResultId IS NOT NULL
                SELECT @Result = 'DUPLICATE', @Message = N'This message was already stored.';
        END

        /* ---------- Find the order ---------- */

        DECLARE @Matches TABLE (InternalOrderId BIGINT, HospitalId INT, InternalPatientId BIGINT, PatientId NVARCHAR(64), AccessionNumber NVARCHAR(16));
        IF @Result = 'OK'
        BEGIN
            INSERT INTO @Matches
            SELECT o.InternalOrderId, o.HospitalId, o.InternalPatientId, o.PatientId, o.AccessionNumber
            FROM dbo.Orders o WITH (UPDLOCK, HOLDLOCK)
            WHERE (@InternalOrderId IS NOT NULL AND o.InternalOrderId = @InternalOrderId)
               OR (@InternalOrderId IS NULL AND o.AccessionNumber = @AccessionNumber
                   AND (@IssuerOfPatientId IS NULL OR o.IssuerOfPatientId = @IssuerOfPatientId));

            DECLARE @Count INT = (SELECT COUNT(*) FROM @Matches);
            IF @Count = 0
                SELECT @Result = 'ORDER_NOT_FOUND',
                       @Message = CONCAT(N'No order matches ', COALESCE(N'id ' + CAST(@InternalOrderId AS NVARCHAR(20)), N'accession ' + @AccessionNumber),
                                         CASE WHEN @IssuerOfPatientId IS NOT NULL THEN N' at issuer ' + @IssuerOfPatientId ELSE N'' END, N'.');
            ELSE IF @Count > 1
                SELECT @Result = 'AMBIGUOUS', @Message = CONCAT(N'Accession ', @AccessionNumber, N' exists at more than one hospital; send the issuer of patient id.');
            ELSE IF @PatientId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM @Matches WHERE PatientId = @PatientId)
                SELECT @Result = 'PATIENT_MISMATCH', @OrderId = (SELECT InternalOrderId FROM @Matches),
                       @Message = CONCAT(N'Patient ', @PatientId, N' does not match the order''s patient.');
        END

        /* ---------- Store ---------- */

        IF @Result = 'OK'
        BEGIN
            DECLARE @New TABLE (InternalResultId BIGINT);
            INSERT INTO dbo.OrderResults (InternalOrderId, HospitalId, InternalPatientId, AccessionNumber, ResultStatus, ResultFormat,
                                          ResultTitle, ResultText, ResultPdf, ResultDateTime, ResultingPhysician,
                                          SendingApplication, SendingFacility, MessageControlId)
            OUTPUT inserted.InternalResultId INTO @New (InternalResultId)
            SELECT m.InternalOrderId, m.HospitalId, m.InternalPatientId, m.AccessionNumber, @Status, @Format,
                   @ResultTitle, @ResultText, @Pdf,
                   COALESCE(CONVERT(DATETIME2(0), SWITCHOFFSET(@ResultDateTime, '+00:00')), CONVERT(DATETIME2(0), SYSUTCDATETIME())),
                   NULLIF(LTRIM(RTRIM(@ResultingPhysician)), N''),
                   @SendingApplication, NULLIF(LTRIM(RTRIM(@SendingFacility)), N''), @MessageControlId
            FROM @Matches m;
            SELECT @ResultId = InternalResultId FROM @New;
            SELECT @OrderId = InternalOrderId FROM @Matches;

            IF @UpdateOrderStatus = 1 AND @Status IN ('F', 'C')
            BEGIN
                UPDATE o
                SET OrderStatusId = rs.OrderStatusId, UpdatedAt = SYSUTCDATETIME(),
                    LASTUPDATEUSER = LEFT(COALESCE(@SendingApplication, N'Interface'), 100)
                FROM dbo.Orders o
                JOIN dbo.OrderStatuses cur ON cur.OrderStatusId = o.OrderStatusId
                JOIN dbo.OrderStatuses rs ON rs.HospitalId = o.HospitalId AND rs.StatusCode = N'REPORTED' AND rs.IsActive = 1
                WHERE o.InternalOrderId = @OrderId
                  AND cur.IsFinal = 0;
            END
        END

        -- Nothing is written unless @Result is OK, so committing never keeps a partial change. A ROLLBACK here
        -- would also undo a transaction the caller had open.
        COMMIT;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        THROW;
    END CATCH

    SELECT @Result AS Result, @ResultId AS InternalResultId, @OrderId AS InternalOrderId, @Message AS Message;
END
GO

/* ---------- One-time history for orders that existed before the audit log ---------- */

IF NOT EXISTS (SELECT 1 FROM dbo.StudyAuditLog WHERE EventType IN ('CREATED', 'UPDATED', 'DELETED'))
BEGIN
    INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, UserId, UserDisplayName, UserName, Detail, EventAt)
    SELECT e.INTERNALSTUDYID, o.AccessionNumber, e.INTERNALPATIENTID, o.PatientId, o.HospitalId, h.HospitalName,
           CASE e.EVENT_REASON WHEN 'INSERTED' THEN 'CREATED' ELSE e.EVENT_REASON END,
           e.LASTUPDATEUSERID, u.DisplayName, COALESCE(u.Username, e.LASTUPDATEUSER),
           CASE e.EVENT_REASON
               WHEN 'INSERTED' THEN N'Order placed (from event history; the values entered were not recorded)'
               WHEN 'UPDATED'  THEN N'Order updated (from event history; the changed fields were not recorded)'
               ELSE N'Order deleted (from event history)'
           END,
           e.EVENT_TIME
    FROM dbo.EVENT_QUEUE e
    LEFT JOIN dbo.Orders o ON o.InternalOrderId = e.INTERNALSTUDYID
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = o.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = e.LASTUPDATEUSERID
    WHERE e.MESSAGE_TYPE = 'ORM' AND e.MESSAGE_EVENT = 'O01' AND e.INTERNALSTUDYID IS NOT NULL;

    INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, UserName, Detail, EventAt)
    SELECT r.InternalOrderId, r.AccessionNumber, r.InternalPatientId, o.PatientId, r.HospitalId, h.HospitalName,
           'RESULT_RECEIVED', COALESCE(r.SendingApplication, N'Interface'),
           CONCAT(N'Result received (', CASE r.ResultFormat WHEN 'PDF' THEN N'PDF' ELSE N'text' END, N')'), r.ReceivedAt
    FROM dbo.OrderResults r
    LEFT JOIN dbo.Orders o ON o.InternalOrderId = r.InternalOrderId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = r.HospitalId;

    PRINT 'Added audit history for existing orders from EVENT_QUEUE and received results';
END
GO

/* ---------- Privilege to read the log ---------- */

IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'ORDERS_AUDIT')
BEGIN
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('ORDERS_AUDIT', N'Can view study audit log', N'Orders',
            N'See who placed, opened and changed an order, its results, and what was changed.', 122);
    -- First run: whoever can read patient audit logs can read study audit logs.
    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT DISTINCT RoleId, 'ORDERS_AUDIT' FROM dbo.RolePrivileges WHERE PrivilegeCode = 'PATIENTS_AUDIT';
    INSERT INTO dbo.UserPrivileges (UserId, HospitalId, PrivilegeCode, GrantedBy)
    SELECT DISTINCT UserId, HospitalId, 'ORDERS_AUDIT', GrantedBy FROM dbo.UserPrivileges WHERE PrivilegeCode = 'PATIENTS_AUDIT';
    PRINT 'Added privilege ORDERS_AUDIT to every role and user that can read patient audit logs';
END
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, 'ORDERS_AUDIT'
FROM dbo.Roles r
WHERE r.RoleCode = N'ADMIN'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = 'ORDERS_AUDIT');
GO

GRANT SELECT, INSERT ON dbo.StudyAuditLog TO [$(APP_LOGIN)];
GO

PRINT 'Study audit log is in place';
GO

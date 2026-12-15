-- HScale: documents attached to an order (study), e.g. order form, consent form, or a report uploaded by hand
-- when it did not arrive over HL7 (idempotent).
--   * Files are stored on the application server under <DOCUMENTS_DIR>/orders/<InternalOrderId>/; the row holds the path.
--   * Every document added writes an ORU^R01 row to EVENT_QUEUE (INTERNALPATIENTID, INTERNALSTUDYID = order id,
--     INTERNALDOCUMENTID). A deleted document writes ORU^R01 DELETED. Trigger TR_OrderDocuments_Events, so a row
--     inserted in SQL is covered too.
--   * A document of type 'Report' also becomes a PDF result in dbo.OrderResults (status F, ResultSource MANUAL,
--     InternalDocumentId set), so it shows in the Result column and viewer like an HL7 report. Its bytes are read
--     from the file, not copied into the database.
--   * Deleting an order (or its patient) deletes its documents; the app removes the files.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.OrderDocuments', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.OrderDocuments
    (
        InternalDocumentId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OrderDocuments PRIMARY KEY,
        InternalOrderId    BIGINT        NOT NULL
                           CONSTRAINT FK_OrderDocuments_Orders REFERENCES dbo.Orders (InternalOrderId) ON DELETE CASCADE,
        -- Copied from the order, for the event row and for history.
        HospitalId         INT           NOT NULL,
        InternalPatientId  BIGINT        NOT NULL,
        AccessionNumber    NVARCHAR(16)  NOT NULL,
        DocumentType       NVARCHAR(50)  NOT NULL,
        DocumentTitle      NVARCHAR(200) NOT NULL,
        DocumentPath       NVARCHAR(400) NOT NULL,
        OriginalFileName   NVARCHAR(255) NULL,
        MimeType           VARCHAR(100)  NOT NULL,
        FileSizeBytes      BIGINT        NOT NULL,
        UploadedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_OrderDocuments_UploadedAt DEFAULT SYSUTCDATETIME(),
        -- No foreign key: the id is kept as history even after that user account is deleted.
        LASTUPDATEUSERID   INT           NULL,
        LASTUPDATEUSER     NVARCHAR(100) NULL,
        CONSTRAINT CK_OrderDocuments_Report CHECK (DocumentType <> N'Report' OR MimeType = 'application/pdf')
    );
    CREATE INDEX IX_OrderDocuments_Order ON dbo.OrderDocuments (InternalOrderId, UploadedAt DESC);
    PRINT 'Created table dbo.OrderDocuments';
END
GO

EXEC dbo.usp_Schema_TrackLastUpdateUser @Table = N'OrderDocuments';
GO

/* ---------- EVENT_QUEUE and OrderResults gain a link to the document ---------- */

IF COL_LENGTH(N'dbo.EVENT_QUEUE', N'INTERNALDOCUMENTID') IS NULL
BEGIN
    ALTER TABLE dbo.EVENT_QUEUE ADD INTERNALDOCUMENTID BIGINT NULL;
    PRINT 'Added column dbo.EVENT_QUEUE.INTERNALDOCUMENTID';
END
GO

IF COL_LENGTH(N'dbo.OrderResults', N'InternalDocumentId') IS NULL
BEGIN
    ALTER TABLE dbo.OrderResults ADD
        InternalDocumentId BIGINT NULL CONSTRAINT FK_OrderResults_OrderDocuments REFERENCES dbo.OrderDocuments (InternalDocumentId),
        -- HL7: received from the interface engine. MANUAL: uploaded by a user as a Report document.
        ResultSource       VARCHAR(10) NOT NULL CONSTRAINT DF_OrderResults_ResultSource DEFAULT 'HL7'
                           CONSTRAINT CK_OrderResults_ResultSource CHECK (ResultSource IN ('HL7', 'MANUAL')),
        LASTUPDATEUSERID   INT NULL,
        LASTUPDATEUSER     NVARCHAR(100) NULL;
    PRINT 'OrderResults can hold reports uploaded as order documents';
END
GO

-- One result per document. HL7 rows have no document, so the key falls back to the (negated) result id; a
-- filtered index would make writes fail from sessions with QUOTED_IDENTIFIER OFF.
IF COL_LENGTH(N'dbo.OrderResults', N'DocumentKey') IS NULL
    ALTER TABLE dbo.OrderResults ADD DocumentKey AS (COALESCE(InternalDocumentId, -InternalResultId)) PERSISTED;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.OrderResults') AND name = N'UX_OrderResults_Document')
    CREATE UNIQUE INDEX UX_OrderResults_Document ON dbo.OrderResults (DocumentKey);
GO

-- A PDF result is either inline bytes (HL7) or a link to an uploaded document's file.
IF EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_OrderResults_Content' AND definition NOT LIKE N'%InternalDocumentId%')
    ALTER TABLE dbo.OrderResults DROP CONSTRAINT CK_OrderResults_Content;
IF OBJECT_ID(N'dbo.CK_OrderResults_Content', N'C') IS NULL
    ALTER TABLE dbo.OrderResults ADD CONSTRAINT CK_OrderResults_Content CHECK (
        (ResultFormat = 'TEXT' AND ResultText IS NOT NULL AND ResultPdf IS NULL AND InternalDocumentId IS NULL)
        OR (ResultFormat = 'PDF' AND (ResultPdf IS NOT NULL OR InternalDocumentId IS NOT NULL)));
GO

EXEC dbo.usp_Schema_TrackLastUpdateUser @Table = N'OrderResults';
GO

/* ---------- Events, results and audit for documents ---------- */

CREATE OR ALTER TRIGGER dbo.TR_OrderDocuments_Events
ON dbo.OrderDocuments
AFTER INSERT, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF EXISTS (SELECT 1 FROM inserted)
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALDOCUMENTID,
                                     LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORU', 'R01', i.InternalPatientId, i.InternalOrderId, i.InternalDocumentId,
               a.ActorId, COALESCE(u.Username, i.LASTUPDATEUSER), 'INSERTED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users u ON u.UserId = a.ActorId
        ORDER BY i.InternalDocumentId;

        -- A Report becomes the order's newest result.
        INSERT INTO dbo.OrderResults (InternalOrderId, HospitalId, InternalPatientId, AccessionNumber, ResultStatus, ResultFormat,
                                      ResultTitle, ResultDateTime, ResultingPhysician, SendingApplication, InternalDocumentId,
                                      ResultSource, LASTUPDATEUSERID, LASTUPDATEUSER)
        SELECT i.InternalOrderId, i.HospitalId, i.InternalPatientId, i.AccessionNumber, 'F', 'PDF',
               i.DocumentTitle, CONVERT(DATETIME2(0), i.UploadedAt), NULL, N'Uploaded', i.InternalDocumentId,
               'MANUAL', a.ActorId, COALESCE(u.Username, i.LASTUPDATEUSER)
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users u ON u.UserId = a.ActorId
        WHERE i.DocumentType = N'Report';

        INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                       EventType, UserId, UserDisplayName, UserName, Detail, EventAt)
        SELECT i.InternalOrderId, i.AccessionNumber, i.InternalPatientId, o.PatientId, i.HospitalId, h.HospitalName,
               'DOCUMENT_ADDED', a.ActorId, u.DisplayName, COALESCE(u.Username, i.LASTUPDATEUSER),
               LEFT(CONCAT(i.DocumentTitle, N' (', i.DocumentType, N')'), 400), i.UploadedAt
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users u ON u.UserId = a.ActorId
        LEFT JOIN dbo.Orders o ON o.InternalOrderId = i.InternalOrderId
        LEFT JOIN dbo.Hospitals h ON h.HospitalId = i.HospitalId;
    END

    IF EXISTS (SELECT 1 FROM deleted) AND NOT EXISTS (SELECT 1 FROM inserted)
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALDOCUMENTID,
                                     LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORU', 'R01', d.InternalPatientId, d.InternalOrderId, d.InternalDocumentId,
               @SessionUserId, (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
        FROM deleted d
        ORDER BY d.InternalDocumentId;

        -- Not for documents removed with their order: the order's own DELETED entry covers them.
        INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                       EventType, UserId, UserDisplayName, UserName, Detail)
        SELECT d.InternalOrderId, d.AccessionNumber, d.InternalPatientId, o.PatientId, d.HospitalId, h.HospitalName,
               'DOCUMENT_DELETED', @SessionUserId, u.DisplayName, u.Username,
               LEFT(CONCAT(d.DocumentTitle, N' (', d.DocumentType, N')'), 400)
        FROM deleted d
        JOIN dbo.Orders o ON o.InternalOrderId = d.InternalOrderId
        LEFT JOIN dbo.Hospitals h ON h.HospitalId = d.HospitalId
        LEFT JOIN dbo.Users u ON u.UserId = @SessionUserId;
    END
END
GO

-- The result trigger names who uploaded a manual report; an HL7 result names the sending application.
CREATE OR ALTER TRIGGER dbo.TR_OrderResults_Audit
ON dbo.OrderResults
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, UserId, UserDisplayName, UserName, Detail, EventAt)
    SELECT i.InternalOrderId, i.AccessionNumber, i.InternalPatientId, o.PatientId, i.HospitalId, h.HospitalName,
           'RESULT_RECEIVED', i.LASTUPDATEUSERID, u.DisplayName,
           CASE WHEN i.ResultSource = 'MANUAL' THEN COALESCE(u.Username, i.LASTUPDATEUSER) ELSE COALESCE(i.SendingApplication, N'Interface') END,
           LEFT(CONCAT(
               CASE i.ResultStatus WHEN 'F' THEN N'Final' WHEN 'C' THEN N'Corrected' WHEN 'P' THEN N'Preliminary'
                                   WHEN 'A' THEN N'Partial' WHEN 'X' THEN N'Cancelled'
                                   ELSE CAST(i.ResultStatus AS NVARCHAR(1)) COLLATE DATABASE_DEFAULT END,
               CASE WHEN i.ResultSource = 'MANUAL' THEN N' report uploaded (PDF)'
                    ELSE CONCAT(N' result received (', CASE i.ResultFormat WHEN 'PDF' THEN N'PDF' ELSE N'text' END, N')') END,
               CASE WHEN i.ResultTitle IS NOT NULL THEN N': ' + i.ResultTitle ELSE N'' END,
               CASE WHEN i.ResultingPhysician IS NOT NULL THEN N', reported by ' + i.ResultingPhysician ELSE N'' END,
               CASE WHEN i.SendingFacility IS NOT NULL THEN N' from ' + i.SendingFacility ELSE N'' END), 400),
           i.ReceivedAt
    FROM inserted i
    LEFT JOIN dbo.Orders o ON o.InternalOrderId = i.InternalOrderId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = i.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = i.LASTUPDATEUSERID AND i.ResultSource = 'MANUAL';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_StudyAuditLog_EventType' AND definition LIKE N'%DOCUMENT_VIEWED%')
BEGIN
    IF OBJECT_ID(N'dbo.CK_StudyAuditLog_EventType', N'C') IS NOT NULL
        ALTER TABLE dbo.StudyAuditLog DROP CONSTRAINT CK_StudyAuditLog_EventType;
    ALTER TABLE dbo.StudyAuditLog ADD CONSTRAINT CK_StudyAuditLog_EventType CHECK (EventType IN
        ('CREATED', 'UPDATED', 'DELETED', 'VIEWED', 'RESULT_RECEIVED', 'RESULT_VIEWED', 'AUDIT_VIEWED',
         'DOCUMENT_ADDED', 'DOCUMENT_VIEWED', 'DOCUMENT_DELETED'));
    PRINT 'Study audit log accepts document events';
END
GO

/* ---------- Deletes return the files the app must remove ---------- */

/*
  Deletes one order document (and the result it created, if it was a Report). Records the actor for the
  ORU^R01 DELETED event. Result set: Result = OK | NOT_FOUND, plus DocumentPath for the caller to remove.
*/
CREATE OR ALTER PROCEDURE dbo.usp_OrderDocuments_Delete
    @InternalDocumentId BIGINT,
    @InternalOrderId    BIGINT,
    @ActorId            INT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    DECLARE @Path NVARCHAR(400) = NULL;

    BEGIN TRY
        BEGIN TRAN;
        SELECT @Path = DocumentPath FROM dbo.OrderDocuments WITH (UPDLOCK, HOLDLOCK)
        WHERE InternalDocumentId = @InternalDocumentId AND InternalOrderId = @InternalOrderId;

        IF @Path IS NOT NULL
        BEGIN
            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = @ActorId;
            DELETE FROM dbo.OrderResults WHERE InternalDocumentId = @InternalDocumentId;
            DELETE FROM dbo.OrderDocuments WHERE InternalDocumentId = @InternalDocumentId;
            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
        END
        COMMIT;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
        THROW;
    END CATCH

    SELECT CASE WHEN @Path IS NULL THEN 'NOT_FOUND' ELSE 'OK' END AS Result, @Path AS DocumentPath;
END
GO

/*
  Replaces 021_orders_event_queue.sql's version. Result set 1: Result = OK | NOT_FOUND | STALE.
  Result set 2: the order's document files, for the caller to remove.
*/
CREATE OR ALTER PROCEDURE dbo.usp_Orders_Delete
    @InternalOrderId BIGINT,
    @Version         BINARY(8),
    @ActorId         INT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @Result VARCHAR(20) = 'OK', @RowVer BINARY(8), @Found BIT = 0;
    DECLARE @Paths TABLE (DocumentPath NVARCHAR(400));

    BEGIN TRY
        BEGIN TRAN;

        SELECT @RowVer = RowVer, @Found = 1
        FROM dbo.Orders WITH (UPDLOCK, HOLDLOCK)
        WHERE InternalOrderId = @InternalOrderId;

        IF @Found = 0                SET @Result = 'NOT_FOUND';
        ELSE IF @RowVer <> @Version  SET @Result = 'STALE';

        IF @Result = 'OK'
        BEGIN
            INSERT INTO @Paths SELECT DocumentPath FROM dbo.OrderDocuments WHERE InternalOrderId = @InternalOrderId;
            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = @ActorId;
            -- Results first: a manual report's result points at its document.
            DELETE FROM dbo.OrderResults WHERE InternalOrderId = @InternalOrderId;
            DELETE FROM dbo.Orders WHERE InternalOrderId = @InternalOrderId;
            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
            COMMIT;
        END
        ELSE
            ROLLBACK;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
        THROW;
    END CATCH

    SELECT @Result AS Result;
    SELECT DocumentPath FROM @Paths;
END
GO

/* Replaces 016_patients.sql's version: also returns the files of the patient's order documents. */
CREATE OR ALTER PROCEDURE dbo.usp_Patients_Delete
    @InternalPatientId BIGINT,
    @Version           BINARY(8),
    @ActorId           INT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @Result VARCHAR(20) = 'OK', @RowVer BINARY(8), @Found BIT = 0;
    DECLARE @Paths TABLE (DocumentPath NVARCHAR(400));

    BEGIN TRY
        BEGIN TRAN;

        SELECT @RowVer = RowVer, @Found = 1
        FROM dbo.Patients WITH (UPDLOCK, HOLDLOCK)
        WHERE InternalPatientId = @InternalPatientId;

        IF @Found = 0                SET @Result = 'NOT_FOUND';
        ELSE IF @RowVer <> @Version  SET @Result = 'STALE';

        IF @Result = 'OK'
        BEGIN
            INSERT INTO @Paths SELECT DocumentPath FROM dbo.PatientDocuments WHERE InternalPatientId = @InternalPatientId;
            INSERT INTO @Paths SELECT d.DocumentPath FROM dbo.OrderDocuments d JOIN dbo.Orders o ON o.InternalOrderId = d.InternalOrderId
                               WHERE o.InternalPatientId = @InternalPatientId;

            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = @ActorId;
            DELETE r FROM dbo.OrderResults r JOIN dbo.Orders o ON o.InternalOrderId = r.InternalOrderId WHERE o.InternalPatientId = @InternalPatientId;
            DELETE FROM dbo.Patients WHERE InternalPatientId = @InternalPatientId;
            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
            COMMIT;
        END
        ELSE
            ROLLBACK;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        -- Pooled connections keep their session context, so never leave the actor set behind.
        EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
        THROW;
    END CATCH

    SELECT @Result AS Result;
    SELECT DocumentPath FROM @Paths;
END
GO

/* ---------- Privileges ---------- */

MERGE dbo.Privileges AS target
USING (VALUES
    ('ORDER_DOCUMENTS_VIEW',   N'Can view order documents',   N'Orders', N'Open the documents attached to a hospital''s orders.',             126),
    ('ORDER_DOCUMENTS_ADD',    N'Can add order documents',    N'Orders', N'Attach documents to orders, including reports uploaded by hand.',   127),
    ('ORDER_DOCUMENTS_DELETE', N'Can delete order documents', N'Orders', N'Remove documents attached to orders.',                             128)
) AS source (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
ON target.PrivilegeCode = source.PrivilegeCode
WHEN NOT MATCHED THEN
    INSERT (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES (source.PrivilegeCode, source.PrivilegeName, source.Category, source.Description, source.SortOrder);
GO

-- First run only: mirror the patient document privileges, limited to roles that can see orders.
IF NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges WHERE PrivilegeCode LIKE 'ORDER_DOCUMENTS[_]%')
BEGIN
    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT DISTINCT rp.RoleId, m.NewCode
    FROM dbo.RolePrivileges rp
    JOIN (VALUES ('DOCUMENTS_VIEW', 'ORDER_DOCUMENTS_VIEW'), ('DOCUMENTS_ADD', 'ORDER_DOCUMENTS_ADD'), ('DOCUMENTS_DELETE', 'ORDER_DOCUMENTS_DELETE')) m (OldCode, NewCode)
      ON m.OldCode = rp.PrivilegeCode
    WHERE EXISTS (SELECT 1 FROM dbo.RolePrivileges x WHERE x.RoleId = rp.RoleId AND x.PrivilegeCode = 'ORDERS_ACCESS');
    PRINT 'Gave the order document privileges to roles that can see orders and have the matching patient document privilege';
END
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, p.PrivilegeCode
FROM dbo.Roles r CROSS JOIN dbo.Privileges p
WHERE r.RoleCode = N'ADMIN' AND p.PrivilegeCode LIKE 'ORDER_DOCUMENTS[_]%'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = p.PrivilegeCode);
GO

-- The app adds rows and reads them; deletes go through dbo.usp_OrderDocuments_Delete.
GRANT SELECT, INSERT ON dbo.OrderDocuments TO [$(APP_LOGIN)];
GRANT EXECUTE ON OBJECT::dbo.usp_OrderDocuments_Delete TO [$(APP_LOGIN)];
GO

PRINT 'Order documents are in place';
GO

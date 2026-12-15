-- HScale: order results received over HL7 (ORU^R01), as text or PDF (idempotent).
--   * One row per report version: a preliminary, then a final, then any corrections are separate rows. The
--     newest row by ResultDateTime is the order's current result; older rows stay as history.
--   * A row is either TEXT (ResultText) or PDF (ResultPdf, with optional ResultText as a summary/impression).
--   * PDFs live in the database, not on disk: the interface engine writes here directly and may not share the
--     application server's file system.
--   * Results go in through dbo.usp_OrderResults_Receive only; the application reads them and never writes.
--   * Deleting an order (or its patient) deletes its results.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.OrderResults', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.OrderResults
    (
        InternalResultId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OrderResults PRIMARY KEY,
        InternalOrderId    BIGINT         NOT NULL
                           CONSTRAINT FK_OrderResults_Orders REFERENCES dbo.Orders (InternalOrderId) ON DELETE CASCADE,
        -- Copied from the order when the result arrives, for scoping and for the audit trail.
        HospitalId         INT            NOT NULL,
        InternalPatientId  BIGINT         NOT NULL,
        AccessionNumber    NVARCHAR(16)   NOT NULL,
        -- HL7 table 0123 (OBR-25): F final, P preliminary, C corrected, A partial, R not verified, X cancelled, ...
        ResultStatus       CHAR(1) COLLATE Latin1_General_BIN2 NOT NULL
                           CONSTRAINT CK_OrderResults_ResultStatus CHECK (ResultStatus IN ('O', 'I', 'S', 'A', 'P', 'C', 'R', 'F', 'X', 'Y', 'Z')),
        ResultFormat       VARCHAR(10)    NOT NULL
                           CONSTRAINT CK_OrderResults_ResultFormat CHECK (ResultFormat IN ('TEXT', 'PDF')),
        ResultTitle        NVARCHAR(200)  NULL,
        ResultText         NVARCHAR(MAX)  NULL,
        ResultPdf          VARBINARY(MAX) NULL,
        ResultDateTime     DATETIME2(0)   NOT NULL,
        ResultingPhysician NVARCHAR(200)  NULL,

        SendingApplication NVARCHAR(180)  NULL,
        SendingFacility    NVARCHAR(180)  NULL,
        MessageControlId   NVARCHAR(50)   NULL,
        ReceivedAt         DATETIME2(3)   NOT NULL CONSTRAINT DF_OrderResults_ReceivedAt DEFAULT SYSUTCDATETIME(),

        CONSTRAINT CK_OrderResults_Content CHECK (
            (ResultFormat = 'TEXT' AND ResultText IS NOT NULL AND ResultPdf IS NULL)
            OR (ResultFormat = 'PDF' AND ResultPdf IS NOT NULL))
    );
    CREATE INDEX IX_OrderResults_Order ON dbo.OrderResults (InternalOrderId, ResultDateTime DESC, InternalResultId DESC)
        INCLUDE (ResultStatus, ResultFormat);
    CREATE INDEX IX_OrderResults_Message ON dbo.OrderResults (SendingApplication, MessageControlId);
    PRINT 'Created table dbo.OrderResults';
END
GO

/*
  Stores one result for an order. Called by the interface engine for each ORU^R01 report.

  Finding the order:
    @InternalOrderId when known (e.g. echoed back from the ORM placer order number), otherwise @AccessionNumber.
    Accession numbers are unique per hospital only, so @IssuerOfPatientId (the hospital's issuer, PID-3.4) narrows
    the match when the same accession exists at more than one hospital.
  Safety: when @PatientId (PID-3.1) is given it must equal the order's PatientId, so a result never lands on
    another patient's order.
  @ResultText is plain text: HL7 escapes (\.br\, \F\, ...) must already be decoded and OBX lines joined with line breaks.
  @PdfBase64: the base64 data of an ED value (OBX-5.5); line breaks and spaces in it are ignored.
  @ResultDateTime: include the UTC offset ('2026-11-28 10:42:00 -05:00'). A value without one is taken as UTC.
  @UpdateOrderStatus: a final or corrected result moves an open order to the hospital's REPORTED status.
    That status change writes an ORM^O01 UPDATED event to EVENT_QUEUE like any other order change.
  Repeat deliveries of the same message (same @SendingApplication + @MessageControlId) are stored once.

  Result row: Result = OK | DUPLICATE | ORDER_NOT_FOUND | AMBIGUOUS | PATIENT_MISMATCH | INVALID,
              plus InternalResultId, InternalOrderId and Message. Only OK and DUPLICATE stored (or already had) the result.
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
                SET OrderStatusId = rs.OrderStatusId, UpdatedAt = SYSUTCDATETIME()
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

/* ---------- Privilege to see results ---------- */

IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'ORDER_RESULTS_VIEW')
BEGIN
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('ORDER_RESULTS_VIEW', N'Can view order results', N'Orders', N'Open the reports (text or PDF) received for a hospital''s orders.', 115);

    -- First run only: whoever could see orders can see their results; remove it from a role to restrict it.
    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT DISTINCT rp.RoleId, 'ORDER_RESULTS_VIEW' FROM dbo.RolePrivileges rp WHERE rp.PrivilegeCode = 'ORDERS_ACCESS';
    INSERT INTO dbo.UserPrivileges (UserId, HospitalId, PrivilegeCode, GrantedBy)
    SELECT DISTINCT up.UserId, up.HospitalId, 'ORDER_RESULTS_VIEW', up.GrantedBy FROM dbo.UserPrivileges up WHERE up.PrivilegeCode = 'ORDERS_ACCESS';
    PRINT 'Added privilege ORDER_RESULTS_VIEW to every role and user that can access orders';
END
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, 'ORDER_RESULTS_VIEW'
FROM dbo.Roles r
WHERE r.RoleCode = N'ADMIN'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = 'ORDER_RESULTS_VIEW');
GO

/* ---------- Opening a result is recorded in the patient audit log ---------- */

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints
               WHERE name = N'CK_PatientAuditLog_EventType' AND definition LIKE N'%RESULT_VIEWED%')
BEGIN
    IF OBJECT_ID(N'dbo.CK_PatientAuditLog_EventType', N'C') IS NOT NULL
        ALTER TABLE dbo.PatientAuditLog DROP CONSTRAINT CK_PatientAuditLog_EventType;
    ALTER TABLE dbo.PatientAuditLog ADD CONSTRAINT CK_PatientAuditLog_EventType CHECK (EventType IN
        ('REGISTERED', 'UPDATED', 'DELETED', 'HOSPITAL_LINKED', 'VIEWED',
         'DOCUMENT_ADDED', 'DOCUMENT_VIEWED', 'DOCUMENT_DELETED', 'AUDIT_VIEWED', 'RESULT_VIEWED'));
    PRINT 'Patient audit log accepts RESULT_VIEWED';
END
GO

GRANT SELECT ON dbo.OrderResults TO [$(APP_LOGIN)];
GO

PRINT 'Order results are in place';
GO

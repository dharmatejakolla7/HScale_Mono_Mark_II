-- HScale: patients, the hospitals they are registered at / visit, and their documents (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* ---------- Patients ---------- */

IF OBJECT_ID(N'dbo.Patients', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Patients
    (
        InternalPatientId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Patients PRIMARY KEY,
        -- When no value is supplied, TR_Patients_EventQueue replaces this placeholder with
        -- IssuerOfPatientId + InternalPatientId. A supplied value is kept as it is.
        PatientId           NVARCHAR(64)  NOT NULL
                            CONSTRAINT DF_Patients_PatientId DEFAULT (CONCAT(N'~AUTO~', CONVERT(NVARCHAR(36), NEWID()))),
        IssuerOfPatientId   NVARCHAR(64)  NOT NULL,

        -- Demographics
        Prefix              NVARCHAR(20)  NULL,
        FirstName           NVARCHAR(100) NOT NULL,
        MiddleName          NVARCHAR(100) NULL,
        LastName            NVARCHAR(100) NOT NULL,
        Suffix              NVARCHAR(20)  NULL,
        DateOfBirth         DATE          NULL,
        Sex                 NVARCHAR(10)  NULL CONSTRAINT CK_Patients_Sex CHECK (Sex IN (N'Female', N'Male', N'Other', N'Unknown')),
        MaritalStatus       NVARCHAR(20)  NULL
                            CONSTRAINT CK_Patients_MaritalStatus CHECK (MaritalStatus IN (N'Single', N'Married', N'Divorced', N'Widowed', N'Separated', N'Unknown')),
        Race                NVARCHAR(60)  NULL,
        Ethnicity           NVARCHAR(60)  NULL,

        -- Language
        PreferredLanguage   NVARCHAR(40)  NULL,
        InterpreterRequired BIT           NOT NULL CONSTRAINT DF_Patients_InterpreterRequired DEFAULT 0,

        -- Contact details
        HomePhone           NVARCHAR(30)  NULL,
        MobilePhone         NVARCHAR(30)  NULL,
        WorkPhone           NVARCHAR(30)  NULL,
        Email               NVARCHAR(256) NULL,

        -- Address
        AddressLine1        NVARCHAR(200) NULL,
        AddressLine2        NVARCHAR(200) NULL,
        City                NVARCHAR(100) NULL,
        StateProvince       NVARCHAR(100) NULL,
        PostalCode          NVARCHAR(20)  NULL,
        Country             NVARCHAR(100) NULL,

        -- Guarantor (the person responsible for the bill)
        GuarantorName           NVARCHAR(150) NULL,
        GuarantorRelationship   NVARCHAR(50)  NULL,
        GuarantorPhone          NVARCHAR(30)  NULL,
        GuarantorEmail          NVARCHAR(256) NULL,
        GuarantorAddressLine1   NVARCHAR(200) NULL,
        GuarantorCity           NVARCHAR(100) NULL,
        GuarantorStateProvince  NVARCHAR(100) NULL,
        GuarantorPostalCode     NVARCHAR(20)  NULL,

        -- Emergency contact
        EmergencyContactName         NVARCHAR(150) NULL,
        EmergencyContactRelationship NVARCHAR(50)  NULL,
        EmergencyContactPhone        NVARCHAR(30)  NULL,

        PatientNotes        NVARCHAR(4000) NULL,

        CreatedAt           DATETIME2(3)  NOT NULL CONSTRAINT DF_Patients_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt           DATETIME2(3)  NOT NULL CONSTRAINT DF_Patients_UpdatedAt DEFAULT SYSUTCDATETIME(),
        -- No foreign key: the id is kept as history even after that user account is deleted.
        LASTUPDATEUSERID    INT           NULL,
        RowVer              ROWVERSION    NOT NULL,

        CONSTRAINT CK_Patients_DateOfBirth CHECK (DateOfBirth >= '1900-01-01' AND DateOfBirth <= CAST(GETDATE() AS DATE))
    );

    CREATE UNIQUE INDEX UX_Patients_Issuer_PatientId ON dbo.Patients (IssuerOfPatientId, PatientId);
    CREATE INDEX IX_Patients_Name ON dbo.Patients (LastName, FirstName);
    CREATE INDEX IX_Patients_DateOfBirth ON dbo.Patients (DateOfBirth);
    PRINT 'Created table dbo.Patients';
END
GO

/* ---------- Hospitals a patient is registered at or has visited ---------- */

IF OBJECT_ID(N'dbo.PatientHospitals', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.PatientHospitals
    (
        InternalPatientId BIGINT       NOT NULL
                          CONSTRAINT FK_PatientHospitals_Patients REFERENCES dbo.Patients (InternalPatientId) ON DELETE CASCADE,
        HospitalId        INT          NOT NULL CONSTRAINT FK_PatientHospitals_Hospitals REFERENCES dbo.Hospitals (HospitalId),
        LinkedAt          DATETIME2(3) NOT NULL CONSTRAINT DF_PatientHospitals_LinkedAt DEFAULT SYSUTCDATETIME(),
        LinkedBy          INT          NULL,
        CONSTRAINT PK_PatientHospitals PRIMARY KEY (InternalPatientId, HospitalId)
    );
    CREATE INDEX IX_PatientHospitals_HospitalId ON dbo.PatientHospitals (HospitalId);
    PRINT 'Created table dbo.PatientHospitals';
END
GO

/* ---------- Documents in the patient chart (the files themselves live on the server's disk) ---------- */

IF OBJECT_ID(N'dbo.PatientDocuments', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.PatientDocuments
    (
        InternalDocumentId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_PatientDocuments PRIMARY KEY,
        InternalPatientId  BIGINT        NOT NULL
                           CONSTRAINT FK_PatientDocuments_Patients REFERENCES dbo.Patients (InternalPatientId) ON DELETE CASCADE,
        DocumentPath       NVARCHAR(400) NOT NULL,
        DocumentTitle      NVARCHAR(200) NOT NULL,
        DocumentType       NVARCHAR(50)  NOT NULL,
        OriginalFileName   NVARCHAR(255) NULL,
        MimeType           VARCHAR(100)  NOT NULL,
        FileSizeBytes      BIGINT        NOT NULL,
        HospitalId         INT           NULL CONSTRAINT FK_PatientDocuments_Hospitals REFERENCES dbo.Hospitals (HospitalId),
        UploadedBy         INT           NULL,
        UploadedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_PatientDocuments_UploadedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_PatientDocuments_Patient ON dbo.PatientDocuments (InternalPatientId, UploadedAt DESC);
    PRINT 'Created table dbo.PatientDocuments';
END
GO

/*
  ADT events for every patient inserted (A04), updated (A08) or deleted (A23), with INTERNALPATIENTID set.
  Actor (EVENT_QUEUE.LASTUPDATEUSERID): Patients.LASTUPDATEUSERID when the statement sets it, otherwise
  SESSION_CONTEXT(N'HScaleUserId'). An update that only touches UpdatedAt / LASTUPDATEUSERID writes no event.
  On insert it also fills an automatic PatientId and links the patient to the hospital whose issuer it has.
*/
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

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, EVENT_REASON)
        SELECT 'ADT', 'A04', i.InternalPatientId, COALESCE(i.LASTUPDATEUSERID, @SessionUserId), 'INSERTED'
        FROM inserted i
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
              AND c.name NOT IN (N'UpdatedAt', N'LASTUPDATEUSERID')
              AND c.is_computed = 0
              AND TYPE_NAME(c.system_type_id) <> N'timestamp'
              AND CAST(SUBSTRING(COLUMNS_UPDATED(), (c.column_id - 1) / 8 + 1, 1) AS INT)
                  & POWER(2, (c.column_id - 1) % 8) <> 0
        )
            RETURN;

        DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;

        -- A changed issuer also makes the patient visible at that issuer's hospital.
        INSERT INTO dbo.PatientHospitals (InternalPatientId, HospitalId, LinkedBy)
        SELECT i.InternalPatientId, h.HospitalId, @SessionUserId
        FROM inserted i
        JOIN dbo.Hospitals h ON h.IssuerOfPatientId = i.IssuerOfPatientId
        WHERE NOT EXISTS (SELECT 1 FROM dbo.PatientHospitals ph WHERE ph.InternalPatientId = i.InternalPatientId AND ph.HospitalId = h.HospitalId);

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, EVENT_REASON)
        SELECT 'ADT', 'A08', i.InternalPatientId,
               COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId), 'UPDATED'
        FROM inserted i
        ORDER BY i.InternalPatientId;
        RETURN;
    END

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, EVENT_REASON)
    SELECT 'ADT', 'A23', d.InternalPatientId, @SessionUserId, 'DELETED'
    FROM deleted d
    ORDER BY d.InternalPatientId;
END
GO

/*
  Deletes a patient (their hospital links and document rows go with them by cascade).
  Result set 1: Result = OK | NOT_FOUND | STALE.  Result set 2: the document file paths, for the caller to remove.
*/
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

            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = @ActorId;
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

GRANT SELECT, INSERT, UPDATE ON dbo.Patients TO [$(APP_LOGIN)];
GRANT SELECT, INSERT ON dbo.PatientHospitals TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, DELETE ON dbo.PatientDocuments TO [$(APP_LOGIN)];
GRANT EXECUTE ON OBJECT::dbo.usp_Patients_Delete TO [$(APP_LOGIN)];
GO

PRINT 'Patients, patient hospitals and patient documents are in place';
GO

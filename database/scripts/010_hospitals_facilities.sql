-- HScale: hospitals, imaging facilities with their modalities, and user membership in hospitals (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* ---------- Hospitals ---------- */

IF OBJECT_ID(N'dbo.Hospitals', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Hospitals
    (
        HospitalId        INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Hospitals PRIMARY KEY,
        HospitalName      NVARCHAR(200) NOT NULL CONSTRAINT UQ_Hospitals_HospitalName UNIQUE,
        -- DICOM Issuer of Patient ID (0010,0021): LO, at most 64 characters, no backslash.
        IssuerOfPatientId NVARCHAR(64)  NOT NULL CONSTRAINT UQ_Hospitals_IssuerOfPatientId UNIQUE
                          CONSTRAINT CK_Hospitals_IssuerOfPatientId
                          CHECK (LEN(LTRIM(RTRIM(IssuerOfPatientId))) > 0 AND IssuerOfPatientId NOT LIKE N'%\%'),
        AddressLine1      NVARCHAR(200) NULL,
        AddressLine2      NVARCHAR(200) NULL,
        City              NVARCHAR(100) NULL,
        StateProvince     NVARCHAR(100) NULL,
        PostalCode        NVARCHAR(20)  NULL,
        Country           NVARCHAR(100) NULL,
        ContactName       NVARCHAR(150) NULL,
        ContactTitle      NVARCHAR(100) NULL,
        ContactPhone      NVARCHAR(30)  NULL,
        ContactEmail      NVARCHAR(256) NULL,
        IsActive          BIT           NOT NULL CONSTRAINT DF_Hospitals_IsActive DEFAULT 1,
        CreatedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_Hospitals_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_Hospitals_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID  INT           NULL CONSTRAINT FK_Hospitals_LastUpdateUser REFERENCES dbo.Users (UserId),
        RowVer            ROWVERSION    NOT NULL
    );
    PRINT 'Created table dbo.Hospitals';
END
GO

/* ---------- User membership in hospitals, with a role per hospital ---------- */

IF OBJECT_ID(N'dbo.UserHospitals', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.UserHospitals
    (
        UserId     INT          NOT NULL CONSTRAINT FK_UserHospitals_Users REFERENCES dbo.Users (UserId),
        HospitalId INT          NOT NULL CONSTRAINT FK_UserHospitals_Hospitals REFERENCES dbo.Hospitals (HospitalId),
        RoleId     INT          NOT NULL CONSTRAINT FK_UserHospitals_Roles REFERENCES dbo.Roles (RoleId),
        CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_UserHospitals_CreatedAt DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_UserHospitals PRIMARY KEY (UserId, HospitalId)
    );
    CREATE INDEX IX_UserHospitals_HospitalId ON dbo.UserHospitals (HospitalId) INCLUDE (RoleId);
    CREATE INDEX IX_UserHospitals_RoleId ON dbo.UserHospitals (RoleId);
    PRINT 'Created table dbo.UserHospitals';
END
GO

-- Set whenever the application changes a user's hospitals, so the Users trigger records an UPDATED event.
IF COL_LENGTH(N'dbo.Users', N'MembershipsUpdatedAt') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD MembershipsUpdatedAt DATETIME2(3) NULL;
    PRINT 'Added column dbo.Users.MembershipsUpdatedAt';
END
GO

/* ---------- Modalities (DICOM Modality codes, attribute 0008,0060) ---------- */

IF OBJECT_ID(N'dbo.Modalities', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Modalities
    (
        ModalityCode VARCHAR(16)   NOT NULL CONSTRAINT PK_Modalities PRIMARY KEY,
        ModalityName NVARCHAR(100) NOT NULL,
        IsActive     BIT           NOT NULL CONSTRAINT DF_Modalities_IsActive DEFAULT 1
    );
    PRINT 'Created table dbo.Modalities';
END
GO

MERGE dbo.Modalities AS target
USING (VALUES
    ('CR', N'Computed Radiography'),
    ('CT', N'Computed Tomography'),
    ('DX', N'Digital Radiography'),
    ('ES', N'Endoscopy'),
    ('IO', N'Intra-oral Radiography'),
    ('MG', N'Mammography'),
    ('MR', N'Magnetic Resonance'),
    ('NM', N'Nuclear Medicine'),
    ('OP', N'Ophthalmic Photography'),
    ('PT', N'Positron Emission Tomography (PET)'),
    ('PX', N'Panoramic X-Ray'),
    ('RF', N'Radio Fluoroscopy'),
    ('SM', N'Slide Microscopy'),
    ('US', N'Ultrasound'),
    ('XA', N'X-Ray Angiography'),
    ('XC', N'External-camera Photography'),
    ('OT', N'Other')
) AS source (ModalityCode, ModalityName)
ON target.ModalityCode = source.ModalityCode
WHEN NOT MATCHED THEN INSERT (ModalityCode, ModalityName) VALUES (source.ModalityCode, source.ModalityName);
GO

/* ---------- Imaging facilities and the modalities each one has ---------- */

IF OBJECT_ID(N'dbo.ImagingFacilities', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ImagingFacilities
    (
        FacilityId       INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ImagingFacilities PRIMARY KEY,
        FacilityName     NVARCHAR(200) NOT NULL CONSTRAINT UQ_ImagingFacilities_FacilityName UNIQUE,
        AddressLine1     NVARCHAR(200) NULL,
        AddressLine2     NVARCHAR(200) NULL,
        City             NVARCHAR(100) NULL,
        StateProvince    NVARCHAR(100) NULL,
        PostalCode       NVARCHAR(20)  NULL,
        Country          NVARCHAR(100) NULL,
        IsActive         BIT           NOT NULL CONSTRAINT DF_ImagingFacilities_IsActive DEFAULT 1,
        CreatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_ImagingFacilities_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_ImagingFacilities_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID INT           NULL CONSTRAINT FK_ImagingFacilities_LastUpdateUser REFERENCES dbo.Users (UserId),
        RowVer           ROWVERSION    NOT NULL
    );
    PRINT 'Created table dbo.ImagingFacilities';
END
GO

IF OBJECT_ID(N'dbo.ImagingFacilityModalities', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ImagingFacilityModalities
    (
        FacilityId   INT         NOT NULL CONSTRAINT FK_ImagingFacilityModalities_Facility
                     REFERENCES dbo.ImagingFacilities (FacilityId) ON DELETE CASCADE,
        ModalityCode VARCHAR(16) NOT NULL CONSTRAINT FK_ImagingFacilityModalities_Modality
                     REFERENCES dbo.Modalities (ModalityCode),
        CONSTRAINT PK_ImagingFacilityModalities PRIMARY KEY (FacilityId, ModalityCode)
    );
    CREATE INDEX IX_ImagingFacilityModalities_ModalityCode ON dbo.ImagingFacilityModalities (ModalityCode);
    PRINT 'Created table dbo.ImagingFacilityModalities';
END
GO

/* ---------- Starting hospital: every existing user must belong to at least one ---------- */

IF NOT EXISTS (SELECT 1 FROM dbo.Hospitals)
BEGIN
    INSERT INTO dbo.Hospitals (HospitalName, IssuerOfPatientId) VALUES (N'Main Hospital', N'MAIN');

    -- Direct insert into UserHospitals: no EVENT_QUEUE rows are written for this one-time assignment.
    INSERT INTO dbo.UserHospitals (UserId, HospitalId, RoleId)
    SELECT u.UserId, h.HospitalId, u.RoleId
    FROM dbo.Users u
    CROSS JOIN dbo.Hospitals h
    WHERE h.IssuerOfPatientId = N'MAIN'
      AND NOT EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = u.UserId);

    PRINT CONCAT('Created "Main Hospital" and assigned ', @@ROWCOUNT, ' existing users to it with their current role');
END
GO

/* ---------- Application permissions ---------- */

GRANT SELECT ON dbo.Hospitals TO [$(APP_LOGIN)];
GRANT SELECT ON dbo.Modalities TO [$(APP_LOGIN)];
GRANT SELECT ON dbo.ImagingFacilities TO [$(APP_LOGIN)];
GRANT SELECT ON dbo.ImagingFacilityModalities TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.UserHospitals TO [$(APP_LOGIN)];
GO

PRINT 'Hospitals, imaging facilities and user hospital memberships are in place';
GO

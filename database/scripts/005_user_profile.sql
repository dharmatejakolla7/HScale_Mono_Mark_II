-- HScale: user demographics, contact details and address on dbo.Users (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

-- Demographics
IF COL_LENGTH(N'dbo.Users', N'Prefix') IS NULL            ALTER TABLE dbo.Users ADD Prefix            NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Users', N'FirstName') IS NULL         ALTER TABLE dbo.Users ADD FirstName         NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Users', N'MiddleName') IS NULL        ALTER TABLE dbo.Users ADD MiddleName        NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Users', N'LastName') IS NULL          ALTER TABLE dbo.Users ADD LastName          NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Users', N'Suffix') IS NULL            ALTER TABLE dbo.Users ADD Suffix            NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Users', N'Gender') IS NULL            ALTER TABLE dbo.Users ADD Gender            NVARCHAR(10)  NULL;
IF COL_LENGTH(N'dbo.Users', N'DateOfBirth') IS NULL       ALTER TABLE dbo.Users ADD DateOfBirth       DATE          NULL;
IF COL_LENGTH(N'dbo.Users', N'MaritalStatus') IS NULL     ALTER TABLE dbo.Users ADD MaritalStatus     NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Users', N'Nationality') IS NULL       ALTER TABLE dbo.Users ADD Nationality       NVARCHAR(60)  NULL;
IF COL_LENGTH(N'dbo.Users', N'PreferredLanguage') IS NULL ALTER TABLE dbo.Users ADD PreferredLanguage NVARCHAR(40)  NULL;

-- Contact details (Email already exists)
IF COL_LENGTH(N'dbo.Users', N'MobilePhone') IS NULL                  ALTER TABLE dbo.Users ADD MobilePhone                  NVARCHAR(30)  NULL;
IF COL_LENGTH(N'dbo.Users', N'WorkPhone') IS NULL                    ALTER TABLE dbo.Users ADD WorkPhone                    NVARCHAR(30)  NULL;
IF COL_LENGTH(N'dbo.Users', N'WorkPhoneExt') IS NULL                 ALTER TABLE dbo.Users ADD WorkPhoneExt                 NVARCHAR(10)  NULL;
IF COL_LENGTH(N'dbo.Users', N'EmergencyContactName') IS NULL         ALTER TABLE dbo.Users ADD EmergencyContactName         NVARCHAR(150) NULL;
IF COL_LENGTH(N'dbo.Users', N'EmergencyContactRelationship') IS NULL ALTER TABLE dbo.Users ADD EmergencyContactRelationship NVARCHAR(50)  NULL;
IF COL_LENGTH(N'dbo.Users', N'EmergencyContactPhone') IS NULL        ALTER TABLE dbo.Users ADD EmergencyContactPhone        NVARCHAR(30)  NULL;

-- Address
IF COL_LENGTH(N'dbo.Users', N'AddressLine1') IS NULL  ALTER TABLE dbo.Users ADD AddressLine1  NVARCHAR(200) NULL;
IF COL_LENGTH(N'dbo.Users', N'AddressLine2') IS NULL  ALTER TABLE dbo.Users ADD AddressLine2  NVARCHAR(200) NULL;
IF COL_LENGTH(N'dbo.Users', N'City') IS NULL          ALTER TABLE dbo.Users ADD City          NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Users', N'StateProvince') IS NULL ALTER TABLE dbo.Users ADD StateProvince NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Users', N'PostalCode') IS NULL    ALTER TABLE dbo.Users ADD PostalCode    NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Users', N'Country') IS NULL       ALTER TABLE dbo.Users ADD Country       NVARCHAR(100) NULL;
GO

IF OBJECT_ID(N'dbo.CK_Users_Gender', N'C') IS NULL
    ALTER TABLE dbo.Users ADD CONSTRAINT CK_Users_Gender
        CHECK (Gender IN (N'Female', N'Male', N'Other', N'Unknown'));

IF OBJECT_ID(N'dbo.CK_Users_MaritalStatus', N'C') IS NULL
    ALTER TABLE dbo.Users ADD CONSTRAINT CK_Users_MaritalStatus
        CHECK (MaritalStatus IN (N'Single', N'Married', N'Divorced', N'Widowed', N'Separated', N'Unknown'));

IF OBJECT_ID(N'dbo.CK_Users_DateOfBirth', N'C') IS NULL
    ALTER TABLE dbo.Users ADD CONSTRAINT CK_Users_DateOfBirth
        CHECK (DateOfBirth >= '1900-01-01' AND DateOfBirth <= CAST(GETDATE() AS DATE));

IF OBJECT_ID(N'dbo.CK_Users_Email', N'C') IS NULL
    ALTER TABLE dbo.Users ADD CONSTRAINT CK_Users_Email CHECK (Email LIKE N'%_@_%._%');

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_Users_Email' AND object_id = OBJECT_ID(N'dbo.Users'))
    CREATE UNIQUE INDEX UX_Users_Email ON dbo.Users (Email) WHERE Email IS NOT NULL;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Users_RoleId' AND object_id = OBJECT_ID(N'dbo.Users'))
    CREATE INDEX IX_Users_RoleId ON dbo.Users (RoleId);

PRINT 'dbo.Users profile columns, constraints and indexes are in place';
GO

UPDATE dbo.Users
SET FirstName = N'HScale', LastName = N'Administrator', UpdatedAt = SYSUTCDATETIME()
WHERE Username = N'HSCALEADMIN' AND FirstName IS NULL AND LastName IS NULL;
GO

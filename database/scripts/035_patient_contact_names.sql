-- HScale: structured names (prefix, first, middle, last, suffix, country) for the guarantor and the emergency
-- contact on dbo.Patients, plus address and email for the emergency contact (idempotent).
-- GuarantorName and EmergencyContactName are no longer written by the application; they stay in place
-- until a later release removes them.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

-- Guarantor
IF COL_LENGTH(N'dbo.Patients', N'GuarantorPrefix') IS NULL     ALTER TABLE dbo.Patients ADD GuarantorPrefix     NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Patients', N'GuarantorFirstName') IS NULL  ALTER TABLE dbo.Patients ADD GuarantorFirstName  NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Patients', N'GuarantorMiddleName') IS NULL ALTER TABLE dbo.Patients ADD GuarantorMiddleName NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Patients', N'GuarantorLastName') IS NULL   ALTER TABLE dbo.Patients ADD GuarantorLastName   NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Patients', N'GuarantorSuffix') IS NULL     ALTER TABLE dbo.Patients ADD GuarantorSuffix     NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Patients', N'GuarantorCountry') IS NULL    ALTER TABLE dbo.Patients ADD GuarantorCountry    NVARCHAR(100) NULL;

-- Emergency contact
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactPrefix') IS NULL        ALTER TABLE dbo.Patients ADD EmergencyContactPrefix        NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactFirstName') IS NULL     ALTER TABLE dbo.Patients ADD EmergencyContactFirstName     NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactMiddleName') IS NULL    ALTER TABLE dbo.Patients ADD EmergencyContactMiddleName    NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactLastName') IS NULL      ALTER TABLE dbo.Patients ADD EmergencyContactLastName      NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactSuffix') IS NULL        ALTER TABLE dbo.Patients ADD EmergencyContactSuffix        NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactEmail') IS NULL         ALTER TABLE dbo.Patients ADD EmergencyContactEmail         NVARCHAR(256) NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactAddressLine1') IS NULL  ALTER TABLE dbo.Patients ADD EmergencyContactAddressLine1  NVARCHAR(200) NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactCity') IS NULL          ALTER TABLE dbo.Patients ADD EmergencyContactCity          NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactStateProvince') IS NULL ALTER TABLE dbo.Patients ADD EmergencyContactStateProvince NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactPostalCode') IS NULL    ALTER TABLE dbo.Patients ADD EmergencyContactPostalCode    NVARCHAR(20)  NULL;
IF COL_LENGTH(N'dbo.Patients', N'EmergencyContactCountry') IS NULL       ALTER TABLE dbo.Patients ADD EmergencyContactCountry       NVARCHAR(100) NULL;
GO

PRINT 'Guarantor and emergency contact names are in place';
GO

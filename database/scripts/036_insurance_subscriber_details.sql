-- HScale: structured subscriber name and address on dbo.PatientInsurances (idempotent).
-- SubscriberName is no longer written by the application; it stays in place until a later release removes it.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberPrefix') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberPrefix NVARCHAR(20) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberFirstName') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberFirstName NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberMiddleName') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberMiddleName NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberLastName') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberLastName NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberSuffix') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberSuffix NVARCHAR(20) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberAddressLine1') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberAddressLine1 NVARCHAR(200) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberCity') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberCity NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberStateProvince') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberStateProvince NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberPostalCode') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberPostalCode NVARCHAR(20) NULL;
IF COL_LENGTH(N'dbo.PatientInsurances', N'SubscriberCountry') IS NULL ALTER TABLE dbo.PatientInsurances ADD SubscriberCountry NVARCHAR(100) NULL;
GO

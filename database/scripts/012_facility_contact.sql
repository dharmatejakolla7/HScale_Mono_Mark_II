-- HScale: point of contact for imaging centers, matching dbo.Hospitals (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.ImagingFacilities', N'ContactName') IS NULL  ALTER TABLE dbo.ImagingFacilities ADD ContactName  NVARCHAR(150) NULL;
IF COL_LENGTH(N'dbo.ImagingFacilities', N'ContactTitle') IS NULL ALTER TABLE dbo.ImagingFacilities ADD ContactTitle NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.ImagingFacilities', N'ContactPhone') IS NULL ALTER TABLE dbo.ImagingFacilities ADD ContactPhone NVARCHAR(30)  NULL;
IF COL_LENGTH(N'dbo.ImagingFacilities', N'ContactEmail') IS NULL ALTER TABLE dbo.ImagingFacilities ADD ContactEmail NVARCHAR(256) NULL;
GO

PRINT 'dbo.ImagingFacilities point of contact columns are in place';
GO

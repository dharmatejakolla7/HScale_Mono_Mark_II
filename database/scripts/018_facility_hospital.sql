-- HScale: every imaging center belongs to one hospital (idempotent).
--   * dbo.ImagingFacilities.HospitalId links the center to its hospital.
--   * Center names are unique within a hospital rather than across HScale.
--   * Centers that existed before this change are linked to Appollo Hospitals when it exists.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.ImagingFacilities', N'HospitalId') IS NULL
BEGIN
    ALTER TABLE dbo.ImagingFacilities ADD HospitalId INT NULL
        CONSTRAINT FK_ImagingFacilities_Hospitals REFERENCES dbo.Hospitals (HospitalId);
    PRINT 'Added column dbo.ImagingFacilities.HospitalId';
END
GO

UPDATE f
SET HospitalId = h.HospitalId
FROM dbo.ImagingFacilities f
JOIN dbo.Hospitals h ON h.HospitalName = N'Appollo Hospitals'
WHERE f.HospitalId IS NULL;
IF @@ROWCOUNT > 0 PRINT 'Linked existing imaging centers to Appollo Hospitals';
GO

IF EXISTS (SELECT 1 FROM dbo.ImagingFacilities WHERE HospitalId IS NULL)
    PRINT 'WARNING: some imaging centers have no hospital. Set dbo.ImagingFacilities.HospitalId for them and run setup again.';
ELSE IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.ImagingFacilities') AND name = N'HospitalId' AND is_nullable = 1)
BEGIN
    ALTER TABLE dbo.ImagingFacilities ALTER COLUMN HospitalId INT NOT NULL;
    PRINT 'dbo.ImagingFacilities.HospitalId is now required';
END
GO

IF OBJECT_ID(N'dbo.UQ_ImagingFacilities_FacilityName', N'UQ') IS NOT NULL
BEGIN
    ALTER TABLE dbo.ImagingFacilities DROP CONSTRAINT UQ_ImagingFacilities_FacilityName;
    PRINT 'Dropped HScale-wide unique imaging center name';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_ImagingFacilities_Hospital_FacilityName' AND object_id = OBJECT_ID(N'dbo.ImagingFacilities'))
BEGIN
    CREATE UNIQUE INDEX UX_ImagingFacilities_Hospital_FacilityName ON dbo.ImagingFacilities (HospitalId, FacilityName);
    PRINT 'Imaging center names are unique within each hospital';
END
GO

PRINT 'Imaging centers belong to hospitals';
GO

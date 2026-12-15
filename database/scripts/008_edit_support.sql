-- HScale: editing users and roles from the application (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

-- Row versions let the app refuse a save when someone else changed the record after it was opened.
IF COL_LENGTH(N'dbo.Users', N'RowVer') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD RowVer ROWVERSION NOT NULL;
    PRINT 'Added column dbo.Users.RowVer';
END

IF COL_LENGTH(N'dbo.Roles', N'RowVer') IS NULL
BEGIN
    ALTER TABLE dbo.Roles ADD RowVer ROWVERSION NOT NULL;
    PRINT 'Added column dbo.Roles.RowVer';
END

IF COL_LENGTH(N'dbo.Roles', N'UpdatedAt') IS NULL
BEGIN
    ALTER TABLE dbo.Roles ADD UpdatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_Roles_UpdatedAt DEFAULT SYSUTCDATETIME();
    PRINT 'Added column dbo.Roles.UpdatedAt';
END
GO

GRANT UPDATE ON dbo.Roles TO [$(APP_LOGIN)];
GO

PRINT 'Application can now edit users and roles';
GO

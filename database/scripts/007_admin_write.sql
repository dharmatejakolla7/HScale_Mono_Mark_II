-- HScale: let administrators add users and roles from the application (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.Roles', N'LASTUPDATEUSERID') IS NULL
BEGIN
    ALTER TABLE dbo.Roles ADD LASTUPDATEUSERID INT NULL;
    PRINT 'Added column dbo.Roles.LASTUPDATEUSERID';
END
GO

IF OBJECT_ID(N'dbo.FK_Roles_LastUpdateUser', N'F') IS NULL
    ALTER TABLE dbo.Roles ADD CONSTRAINT FK_Roles_LastUpdateUser
        FOREIGN KEY (LASTUPDATEUSERID) REFERENCES dbo.Users (UserId);

-- Two roles with the same display name would be indistinguishable on screen.
-- Once roles belong to hospitals (022), names are unique per hospital instead (UX_Roles_Hospital_Name).
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_Roles_RoleName' AND object_id = OBJECT_ID(N'dbo.Roles'))
   AND COL_LENGTH(N'dbo.Roles', N'HospitalId') IS NULL
    CREATE UNIQUE INDEX UX_Roles_RoleName ON dbo.Roles (RoleName);
GO

-- The Users trigger writes EVENT_QUEUE through ownership chaining, so no grant on EVENT_QUEUE is needed.
GRANT INSERT ON dbo.Users TO [$(APP_LOGIN)];
GRANT INSERT ON dbo.Roles TO [$(APP_LOGIN)];
GO

PRINT 'Application can now add users and roles';
GO

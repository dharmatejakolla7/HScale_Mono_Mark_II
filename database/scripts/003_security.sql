-- HScale: SQL login and least-privilege database user for the HScaleExpress service (idempotent).
SET NOCOUNT ON;
USE [master];
GO

IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'$(APP_LOGIN)')
BEGIN
    CREATE LOGIN [$(APP_LOGIN)] WITH PASSWORD = N'$(APP_PASSWORD)', DEFAULT_DATABASE = [$(DB_NAME)], CHECK_POLICY = ON;
    PRINT 'Created login $(APP_LOGIN)';
END
ELSE
BEGIN
    ALTER LOGIN [$(APP_LOGIN)] WITH PASSWORD = N'$(APP_PASSWORD)';
    ALTER LOGIN [$(APP_LOGIN)] ENABLE;
    PRINT 'Updated password for login $(APP_LOGIN)';
END
GO

USE [$(DB_NAME)];
GO

IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'$(APP_LOGIN)')
    CREATE USER [$(APP_LOGIN)] FOR LOGIN [$(APP_LOGIN)] WITH DEFAULT_SCHEMA = dbo;
-- A database restored from another server keeps the user, but tied to that server's login: re-link it.
ELSE IF NOT EXISTS (SELECT 1 FROM sys.database_principals dp JOIN sys.server_principals sp ON sp.sid = dp.sid
                    WHERE dp.name = N'$(APP_LOGIN)')
BEGIN
    ALTER USER [$(APP_LOGIN)] WITH LOGIN = [$(APP_LOGIN)];
    PRINT 'Re-linked database user $(APP_LOGIN) to this server''s login';
END
GO

GRANT SELECT ON dbo.Roles TO [$(APP_LOGIN)];
GRANT SELECT, UPDATE ON dbo.Users TO [$(APP_LOGIN)];
GRANT SELECT, INSERT ON dbo.LoginAudit TO [$(APP_LOGIN)];
GO

-- HScale: create the application database (idempotent).
SET NOCOUNT ON;

IF DB_ID(N'$(DB_NAME)') IS NULL
BEGIN
    PRINT 'Creating database $(DB_NAME)...';
    CREATE DATABASE [$(DB_NAME)];
END
ELSE
    PRINT 'Database $(DB_NAME) already exists.';
GO

-- ROLLBACK IMMEDIATE disconnects every session, so only switch it on once (not on every setup run).
IF EXISTS (SELECT 1 FROM sys.databases WHERE name = N'$(DB_NAME)' AND is_read_committed_snapshot_on = 0)
    ALTER DATABASE [$(DB_NAME)] SET READ_COMMITTED_SNAPSHOT ON WITH ROLLBACK IMMEDIATE;
GO

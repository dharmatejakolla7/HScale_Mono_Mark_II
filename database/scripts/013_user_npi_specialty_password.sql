-- HScale: NPI and specialty on users, and password-change tracking (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.Users', N'NPI') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD NPI VARCHAR(10) NULL;
    PRINT 'Added column dbo.Users.NPI';
END

IF COL_LENGTH(N'dbo.Users', N'Specialty') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD Specialty NVARCHAR(100) NULL;
    PRINT 'Added column dbo.Users.Specialty';
END

-- Sessions issued before this time are refused, so a password reset signs the user out everywhere.
IF COL_LENGTH(N'dbo.Users', N'PasswordChangedAt') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD PasswordChangedAt DATETIME2(3) NULL;
    PRINT 'Added column dbo.Users.PasswordChangedAt';
END
GO

-- National Provider Identifier: 10 digits starting with 1 or 2 (the check digit is verified by the application).
IF OBJECT_ID(N'dbo.CK_Users_NPI', N'C') IS NULL
    ALTER TABLE dbo.Users ADD CONSTRAINT CK_Users_NPI
        CHECK (NPI LIKE '[12][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]');

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_Users_NPI' AND object_id = OBJECT_ID(N'dbo.Users'))
    CREATE UNIQUE INDEX UX_Users_NPI ON dbo.Users (NPI) WHERE NPI IS NOT NULL;
GO

PRINT 'dbo.Users NPI, specialty and password tracking are in place';
GO

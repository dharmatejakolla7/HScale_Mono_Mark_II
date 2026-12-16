-- HScale: records which version of the code this instance runs (idempotent).
--   * dbo.SystemVersion holds exactly one row: the last merged GitHub pull request applied to this instance.
--     The update banner compares it with the PRs merged into main. 0 / NULL means "nothing applied yet".
--   * The application login can only read it; the installer and the future update step write it.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.SystemVersion', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.SystemVersion (
        SystemVersionId      TINYINT      NOT NULL CONSTRAINT PK_SystemVersion PRIMARY KEY
                                                   CONSTRAINT CK_SystemVersion_SingleRow CHECK (SystemVersionId = 1),
        LastAppliedPrNumber  INT          NOT NULL CONSTRAINT DF_SystemVersion_Pr DEFAULT 0,
        LastAppliedCommitSha CHAR(40)     NULL,
        LastAppliedAt        DATETIME2(0) NULL,
        UpdatedAt            DATETIME2(0) NOT NULL CONSTRAINT DF_SystemVersion_UpdatedAt DEFAULT SYSUTCDATETIME()
    );
    PRINT 'Created dbo.SystemVersion';
END
GO

IF NOT EXISTS (SELECT 1 FROM dbo.SystemVersion)
    INSERT INTO dbo.SystemVersion (SystemVersionId) VALUES (1);
GO

GRANT SELECT ON dbo.SystemVersion TO [$(APP_LOGIN)];
GO

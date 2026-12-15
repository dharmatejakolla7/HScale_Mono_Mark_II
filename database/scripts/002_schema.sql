-- HScale: core security schema (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.Roles', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Roles
    (
        RoleId      INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Roles PRIMARY KEY,
        RoleCode    NVARCHAR(30)  NOT NULL CONSTRAINT UQ_Roles_RoleCode UNIQUE,
        RoleName    NVARCHAR(100) NOT NULL,
        Description NVARCHAR(400) NULL,
        CreatedAt   DATETIME2(3)  NOT NULL CONSTRAINT DF_Roles_CreatedAt DEFAULT SYSUTCDATETIME()
    );
    PRINT 'Created table dbo.Roles';
END
GO

IF OBJECT_ID(N'dbo.Users', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Users
    (
        UserId             INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Users PRIMARY KEY,
        -- Case-insensitive collation: HSCALEADMIN and hscaleadmin are the same account.
        Username           NVARCHAR(50)  COLLATE SQL_Latin1_General_CP1_CI_AS NOT NULL
                           CONSTRAINT UQ_Users_Username UNIQUE,
        PasswordHash       NVARCHAR(100) NOT NULL,
        DisplayName        NVARCHAR(100) NOT NULL,
        Email              NVARCHAR(256) NULL,
        RoleId             INT           NOT NULL CONSTRAINT FK_Users_Roles REFERENCES dbo.Roles (RoleId),
        IsActive           BIT           NOT NULL CONSTRAINT DF_Users_IsActive DEFAULT 1,
        MustChangePassword BIT           NOT NULL CONSTRAINT DF_Users_MustChangePassword DEFAULT 0,
        FailedLoginCount   INT           NOT NULL CONSTRAINT DF_Users_FailedLoginCount DEFAULT 0,
        LockoutUntil       DATETIME2(3)  NULL,
        LastLoginAt        DATETIME2(3)  NULL,
        PreviousLoginAt    DATETIME2(3)  NULL,
        CreatedAt          DATETIME2(3)  NOT NULL CONSTRAINT DF_Users_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt          DATETIME2(3)  NOT NULL CONSTRAINT DF_Users_UpdatedAt DEFAULT SYSUTCDATETIME()
    );
    PRINT 'Created table dbo.Users';
END
GO

IF OBJECT_ID(N'dbo.LoginAudit', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.LoginAudit
    (
        LoginAuditId  BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_LoginAudit PRIMARY KEY,
        UserId        INT           NULL CONSTRAINT FK_LoginAudit_Users REFERENCES dbo.Users (UserId),
        Username      NVARCHAR(50)  NOT NULL,
        Succeeded     BIT           NOT NULL,
        FailureReason NVARCHAR(50)  NULL,
        IpAddress     NVARCHAR(45)  NULL,
        UserAgent     NVARCHAR(400) NULL,
        AttemptedAt   DATETIME2(3)  NOT NULL CONSTRAINT DF_LoginAudit_AttemptedAt DEFAULT SYSUTCDATETIME()
    );
    CREATE INDEX IX_LoginAudit_UserId_AttemptedAt ON dbo.LoginAudit (UserId, AttemptedAt DESC);
    PRINT 'Created table dbo.LoginAudit';
END
GO

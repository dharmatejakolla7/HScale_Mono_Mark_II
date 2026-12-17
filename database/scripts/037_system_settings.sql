-- HScale: system settings and the privileges that open them (idempotent, add-only).
--   * dbo.SystemSettings holds one row per setting that an administrator changes from the Settings screen.
--     A missing row or a NULL value means "use the default".
--   * dbo.SystemSettingHistory records every change (old value, new value, who, when).
--   * SETTINGS_ACCESS opens the Settings screen; SETTINGS_EDIT changes values. Only system administrators can give
--     these out (the app enforces it); on first run only the System Administrator roles hold them.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.SystemSettings', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.SystemSettings (
        SettingKey   VARCHAR(60)    NOT NULL CONSTRAINT PK_SystemSettings PRIMARY KEY,
        SettingValue NVARCHAR(1000) NULL,
        UpdatedAt    DATETIME2(3)   NOT NULL CONSTRAINT DF_SystemSettings_UpdatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy    INT            NULL CONSTRAINT FK_SystemSettings_UpdatedBy REFERENCES dbo.Users (UserId)
    );
    PRINT 'Created dbo.SystemSettings';
END
GO

IF OBJECT_ID(N'dbo.SystemSettingHistory', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.SystemSettingHistory (
        HistoryId  BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_SystemSettingHistory PRIMARY KEY,
        SettingKey VARCHAR(60)    NOT NULL,
        OldValue   NVARCHAR(1000) NULL,
        NewValue   NVARCHAR(1000) NULL,
        ChangedAt  DATETIME2(3)   NOT NULL CONSTRAINT DF_SystemSettingHistory_ChangedAt DEFAULT SYSUTCDATETIME(),
        ChangedBy  INT            NULL CONSTRAINT FK_SystemSettingHistory_ChangedBy REFERENCES dbo.Users (UserId)
    );
    CREATE INDEX IX_SystemSettingHistory_Key ON dbo.SystemSettingHistory (SettingKey, ChangedAt);
    PRINT 'Created dbo.SystemSettingHistory';
END
GO

IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'SETTINGS_ACCESS')
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('SETTINGS_ACCESS', N'Can view system settings', N'System',
            N'Open the Settings screen and see the system configuration. Only HSCALEADMIN can give this privilege.', 900);
GO

IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'SETTINGS_EDIT')
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('SETTINGS_EDIT', N'Can change system settings', N'System',
            N'Change the system configuration on the Settings screen. Needs "Can view system settings". Only HSCALEADMIN can give this privilege.', 910);
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, p.PrivilegeCode
FROM dbo.Roles r
CROSS JOIN (VALUES ('SETTINGS_ACCESS'), ('SETTINGS_EDIT')) AS p (PrivilegeCode)
WHERE r.RoleCode = N'ADMIN'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = p.PrivilegeCode);
GO

GRANT SELECT, INSERT, UPDATE ON dbo.SystemSettings TO [$(APP_LOGIN)];
GRANT SELECT, INSERT ON dbo.SystemSettingHistory TO [$(APP_LOGIN)];
GO

PRINT 'System settings are in place';
GO

-- HScale: hospital-scoped access control (idempotent).
--   * Users.IsSystemAdmin: every privilege in every hospital. HSCALEADMIN is one by default.
--   * A role gives its privileges only at the hospital where the user holds it (dbo.UserHospitals).
--   * Extra privileges are granted per hospital (dbo.UserPrivileges.HospitalId).
--   * Users.RoleId (the "main role") is a label for grouping and gives no privileges.
--   * Every new hospital automatically gets each system administrator as a member.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.Users', N'IsSystemAdmin') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD IsSystemAdmin BIT NOT NULL CONSTRAINT DF_Users_IsSystemAdmin DEFAULT 0;
    PRINT 'Added column dbo.Users.IsSystemAdmin';
END
GO

UPDATE dbo.Users SET IsSystemAdmin = 1 WHERE Username = N'HSCALEADMIN' AND IsSystemAdmin = 0;
GO

/* ---------- Extra privileges become per hospital ---------- */

IF COL_LENGTH(N'dbo.UserPrivileges', N'HospitalId') IS NULL
BEGIN
    ALTER TABLE dbo.UserPrivileges ADD HospitalId INT NULL;
    PRINT 'Added column dbo.UserPrivileges.HospitalId';
END
GO

IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.UserPrivileges') AND name = N'HospitalId' AND is_nullable = 1)
BEGIN
    SET XACT_ABORT ON;
    BEGIN TRAN;

    -- Existing extras (granted before this change) are kept at every hospital the user belongs to.
    -- The old key (UserId, PrivilegeCode) allows one row per privilege, so copy them aside first.
    SELECT UserId, PrivilegeCode, GrantedAt, GrantedBy INTO #OldExtras FROM dbo.UserPrivileges WHERE HospitalId IS NULL;
    DELETE FROM dbo.UserPrivileges WHERE HospitalId IS NULL;

    ALTER TABLE dbo.UserPrivileges DROP CONSTRAINT PK_UserPrivileges;
    ALTER TABLE dbo.UserPrivileges ALTER COLUMN HospitalId INT NOT NULL;
    ALTER TABLE dbo.UserPrivileges ADD CONSTRAINT PK_UserPrivileges PRIMARY KEY (UserId, HospitalId, PrivilegeCode);

    INSERT INTO dbo.UserPrivileges (UserId, PrivilegeCode, GrantedAt, GrantedBy, HospitalId)
    SELECT o.UserId, o.PrivilegeCode, o.GrantedAt, o.GrantedBy, uh.HospitalId
    FROM #OldExtras o
    JOIN dbo.UserHospitals uh ON uh.UserId = o.UserId;

    COMMIT;
    PRINT 'dbo.UserPrivileges is now per hospital';
END
GO

IF OBJECT_ID(N'dbo.FK_UserPrivileges_Hospitals', N'F') IS NULL
    ALTER TABLE dbo.UserPrivileges ADD CONSTRAINT FK_UserPrivileges_Hospitals FOREIGN KEY (HospitalId) REFERENCES dbo.Hospitals (HospitalId);
GO

/* ---------- System administrators belong to every hospital ---------- */

INSERT INTO dbo.UserHospitals (UserId, HospitalId, RoleId)
SELECT u.UserId, h.HospitalId, r.RoleId
FROM dbo.Users u
CROSS JOIN dbo.Hospitals h
-- Only while there is one shared ADMIN role. Once hospitals have their own roles (022), new hospitals add
-- system administrators themselves, so this one-time step is skipped.
JOIN dbo.Roles r ON r.RoleCode = N'ADMIN'
    AND (COL_LENGTH(N'dbo.Roles', N'HospitalId') IS NULL OR (SELECT COUNT(*) FROM dbo.Roles x WHERE x.RoleCode = N'ADMIN') = 1)
WHERE u.IsSystemAdmin = 1
  AND NOT EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = u.UserId AND uh.HospitalId = h.HospitalId);
GO

-- Replaced by the per-hospital version in 022_hospital_roles_and_list_privileges.sql; created here only once.
IF OBJECT_ID(N'dbo.TR_Hospitals_AddSystemAdmins', N'TR') IS NULL
    EXEC(N'CREATE TRIGGER dbo.TR_Hospitals_AddSystemAdmins
ON dbo.Hospitals
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO dbo.UserHospitals (UserId, HospitalId, RoleId)
    SELECT u.UserId, i.HospitalId, r.RoleId
    FROM inserted i
    CROSS JOIN dbo.Users u
    JOIN dbo.Roles r ON r.RoleCode = N''ADMIN''
    WHERE u.IsSystemAdmin = 1
      AND NOT EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = u.UserId AND uh.HospitalId = i.HospitalId);
END');
GO

PRINT 'Hospital-scoped access is in place';
GO

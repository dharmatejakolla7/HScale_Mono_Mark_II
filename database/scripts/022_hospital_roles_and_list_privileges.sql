-- HScale: per-hospital roles, and separate view/edit privileges for codes and insurance (idempotent).
--
-- Privileges
--   * CATALOGS_EDIT is replaced by view and edit privileges for procedure codes, diagnosis codes and insurance
--     companies, plus ORDER_LISTS_EDIT for order statuses and priorities. Whoever held CATALOGS_EDIT gets all
--     seven; whoever could open a hospital before (and so could see its lists) gets the three view privileges.
--
-- Roles
--   * dbo.Roles.HospitalId NULL: a default role. Every new hospital starts with a copy of each default role and its
--     privileges; changing a default later does not change hospitals that already have their copy.
--   * dbo.Roles.HospitalId set: that hospital's own role. Codes and names are unique within a hospital.
--   * A user's role at a hospital must be one of that hospital's roles (composite foreign key on UserHospitals).
--   * Users.RoleId (the main role) is a label for grouping and points to a default role.
--   * The first run copies every existing role into every existing hospital and moves memberships onto the copies.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* ====================================================================================================
   Privileges
   ==================================================================================================== */

MERGE dbo.Privileges AS target
USING (VALUES
    ('PROCEDURE_CODES_VIEW', N'Can view procedure codes',            N'Codes & insurance', N'See a hospital''s procedure codes.',                         96),
    ('PROCEDURE_CODES_EDIT', N'Can edit procedure codes',            N'Codes & insurance', N'Add, change and delete a hospital''s procedure codes.',      97),
    ('DIAGNOSIS_CODES_VIEW', N'Can view diagnosis codes',            N'Codes & insurance', N'See a hospital''s diagnosis codes.',                         98),
    ('DIAGNOSIS_CODES_EDIT', N'Can edit diagnosis codes',            N'Codes & insurance', N'Add, change and delete a hospital''s diagnosis codes.',      99),
    ('INSURANCE_VIEW',       N'Can view insurance companies',        N'Codes & insurance', N'See a hospital''s insurance companies.',                     100),
    ('INSURANCE_EDIT',       N'Can edit insurance companies',        N'Codes & insurance', N'Add, change and delete a hospital''s insurance companies.',  101),
    ('ORDER_LISTS_EDIT',     N'Can edit order statuses & priorities', N'Orders',           N'Add, change and delete a hospital''s order statuses and priorities.', 125)
) AS source (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
ON target.PrivilegeCode = source.PrivilegeCode
WHEN MATCHED THEN
    UPDATE SET PrivilegeName = source.PrivilegeName, Category = source.Category, Description = source.Description, SortOrder = source.SortOrder
WHEN NOT MATCHED THEN
    INSERT (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES (source.PrivilegeCode, source.PrivilegeName, source.Category, source.Description, source.SortOrder);
GO

IF EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'CATALOGS_EDIT')
BEGIN
    SET XACT_ABORT ON;
    BEGIN TRAN;

    DECLARE @Edit TABLE (PrivilegeCode VARCHAR(40) PRIMARY KEY);
    INSERT INTO @Edit VALUES ('PROCEDURE_CODES_VIEW'), ('PROCEDURE_CODES_EDIT'), ('DIAGNOSIS_CODES_VIEW'), ('DIAGNOSIS_CODES_EDIT'),
                             ('INSURANCE_VIEW'), ('INSURANCE_EDIT'), ('ORDER_LISTS_EDIT');
    DECLARE @View TABLE (PrivilegeCode VARCHAR(40) PRIMARY KEY);
    INSERT INTO @View VALUES ('PROCEDURE_CODES_VIEW'), ('DIAGNOSIS_CODES_VIEW'), ('INSURANCE_VIEW');
    -- Before this change, any of these let someone open a hospital, and with it read its lists.
    DECLARE @Openers TABLE (PrivilegeCode VARCHAR(40) PRIMARY KEY);
    INSERT INTO @Openers VALUES ('USERS_ACCESS'), ('HOSPITALS_ADD'), ('IMAGING_FACILITIES_ADD');

    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT DISTINCT rp.RoleId, e.PrivilegeCode
    FROM dbo.RolePrivileges rp CROSS JOIN @Edit e
    WHERE rp.PrivilegeCode = 'CATALOGS_EDIT'
      AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges x WHERE x.RoleId = rp.RoleId AND x.PrivilegeCode = e.PrivilegeCode);

    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT DISTINCT rp.RoleId, v.PrivilegeCode
    FROM dbo.RolePrivileges rp JOIN @Openers o ON o.PrivilegeCode = rp.PrivilegeCode CROSS JOIN @View v
    WHERE NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges x WHERE x.RoleId = rp.RoleId AND x.PrivilegeCode = v.PrivilegeCode);

    INSERT INTO dbo.UserPrivileges (UserId, HospitalId, PrivilegeCode, GrantedBy)
    SELECT DISTINCT up.UserId, up.HospitalId, e.PrivilegeCode, up.GrantedBy
    FROM dbo.UserPrivileges up CROSS JOIN @Edit e
    WHERE up.PrivilegeCode = 'CATALOGS_EDIT'
      AND NOT EXISTS (SELECT 1 FROM dbo.UserPrivileges x WHERE x.UserId = up.UserId AND x.HospitalId = up.HospitalId AND x.PrivilegeCode = e.PrivilegeCode);

    INSERT INTO dbo.UserPrivileges (UserId, HospitalId, PrivilegeCode, GrantedBy)
    SELECT DISTINCT up.UserId, up.HospitalId, v.PrivilegeCode, up.GrantedBy
    FROM dbo.UserPrivileges up JOIN @Openers o ON o.PrivilegeCode = up.PrivilegeCode CROSS JOIN @View v
    WHERE NOT EXISTS (SELECT 1 FROM dbo.UserPrivileges x WHERE x.UserId = up.UserId AND x.HospitalId = up.HospitalId AND x.PrivilegeCode = v.PrivilegeCode);

    DELETE FROM dbo.RolePrivileges WHERE PrivilegeCode = 'CATALOGS_EDIT';
    DELETE FROM dbo.UserPrivileges WHERE PrivilegeCode = 'CATALOGS_EDIT';
    DELETE FROM dbo.Privileges WHERE PrivilegeCode = 'CATALOGS_EDIT';

    COMMIT;
    PRINT 'Replaced CATALOGS_EDIT with separate view and edit privileges';
END
GO

/* ====================================================================================================
   Roles belong to hospitals
   ==================================================================================================== */

IF COL_LENGTH(N'dbo.Roles', N'HospitalId') IS NULL
BEGIN
    ALTER TABLE dbo.Roles ADD HospitalId INT NULL CONSTRAINT FK_Roles_Hospitals REFERENCES dbo.Hospitals (HospitalId);
    PRINT 'Added column dbo.Roles.HospitalId';
END
GO

IF OBJECT_ID(N'dbo.UQ_Roles_RoleCode', N'UQ') IS NOT NULL
    ALTER TABLE dbo.Roles DROP CONSTRAINT UQ_Roles_RoleCode;
IF EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.Roles') AND name = N'UX_Roles_RoleName')
    DROP INDEX UX_Roles_RoleName ON dbo.Roles;
-- One default role per code and name (HospitalId NULL is a single key value here), and one per hospital.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.Roles') AND name = N'UX_Roles_Hospital_Code')
    CREATE UNIQUE INDEX UX_Roles_Hospital_Code ON dbo.Roles (HospitalId, RoleCode);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.Roles') AND name = N'UX_Roles_Hospital_Name')
    CREATE UNIQUE INDEX UX_Roles_Hospital_Name ON dbo.Roles (HospitalId, RoleName);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.Roles') AND name = N'UX_Roles_Hospital_Id')
    CREATE UNIQUE INDEX UX_Roles_Hospital_Id ON dbo.Roles (HospitalId, RoleId);
GO

/* Copies every default role this hospital does not have yet (by code), with its privileges. */
CREATE OR ALTER PROCEDURE dbo.usp_Hospital_SeedRoles
    @HospitalId INT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @New TABLE (RoleId INT PRIMARY KEY, RoleCode NVARCHAR(30));

    INSERT INTO dbo.Roles (HospitalId, RoleCode, RoleName, Description)
    OUTPUT inserted.RoleId, inserted.RoleCode INTO @New (RoleId, RoleCode)
    SELECT @HospitalId, t.RoleCode, t.RoleName, t.Description
    FROM dbo.Roles t
    WHERE t.HospitalId IS NULL
      AND NOT EXISTS (SELECT 1 FROM dbo.Roles x WHERE x.HospitalId = @HospitalId AND x.RoleCode = t.RoleCode);

    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT n.RoleId, tp.PrivilegeCode
    FROM @New n
    JOIN dbo.Roles t ON t.HospitalId IS NULL AND t.RoleCode = n.RoleCode
    JOIN dbo.RolePrivileges tp ON tp.RoleId = t.RoleId;
END
GO

-- Existing hospitals that have no roles of their own yet: copy every role in use today.
DECLARE @Id INT;
DECLARE existing CURSOR LOCAL FAST_FORWARD FOR
    SELECT h.HospitalId FROM dbo.Hospitals h WHERE NOT EXISTS (SELECT 1 FROM dbo.Roles r WHERE r.HospitalId = h.HospitalId);
OPEN existing;
FETCH NEXT FROM existing INTO @Id;
WHILE @@FETCH_STATUS = 0
BEGIN
    EXEC dbo.usp_Hospital_SeedRoles @HospitalId = @Id;
    PRINT CONCAT('Copied the default roles to hospital ', @Id);
    FETCH NEXT FROM existing INTO @Id;
END
CLOSE existing;
DEALLOCATE existing;
GO

-- Memberships still pointing at a default role move to the same role at their hospital.
UPDATE uh
SET RoleId = hr.RoleId
FROM dbo.UserHospitals uh
JOIN dbo.Roles t ON t.RoleId = uh.RoleId AND t.HospitalId IS NULL
JOIN dbo.Roles hr ON hr.HospitalId = uh.HospitalId AND hr.RoleCode = t.RoleCode;
DECLARE @Moved INT = @@ROWCOUNT;
IF @Moved > 0 PRINT CONCAT('Moved ', @Moved, ' hospital memberships onto the hospital''s own roles');
GO

IF OBJECT_ID(N'dbo.FK_UserHospitals_Roles', N'F') IS NOT NULL
    ALTER TABLE dbo.UserHospitals DROP CONSTRAINT FK_UserHospitals_Roles;
IF OBJECT_ID(N'dbo.FK_UserHospitals_HospitalRoles', N'F') IS NULL
BEGIN
    ALTER TABLE dbo.UserHospitals ADD CONSTRAINT FK_UserHospitals_HospitalRoles
        FOREIGN KEY (HospitalId, RoleId) REFERENCES dbo.Roles (HospitalId, RoleId);
    PRINT 'A user''s role at a hospital must now be one of that hospital''s roles';
END
GO

/* ---------- New hospitals: copy the default roles, then add every system administrator ---------- */

-- Same name as the trigger from 015_hospital_scoped_access.sql, which this replaces.
CREATE OR ALTER TRIGGER dbo.TR_Hospitals_AddSystemAdmins
ON dbo.Hospitals
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @Id INT;
    DECLARE hospitals CURSOR LOCAL FAST_FORWARD FOR SELECT HospitalId FROM inserted;
    OPEN hospitals;
    FETCH NEXT FROM hospitals INTO @Id;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        EXEC dbo.usp_Hospital_SeedRoles @HospitalId = @Id;
        FETCH NEXT FROM hospitals INTO @Id;
    END
    CLOSE hospitals;
    DEALLOCATE hospitals;

    INSERT INTO dbo.UserHospitals (UserId, HospitalId, RoleId)
    SELECT u.UserId, i.HospitalId, r.RoleId
    FROM inserted i
    CROSS JOIN dbo.Users u
    JOIN dbo.Roles r ON r.HospitalId = i.HospitalId AND r.RoleCode = N'ADMIN'
    WHERE u.IsSystemAdmin = 1
      AND NOT EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = u.UserId AND uh.HospitalId = i.HospitalId);
END
GO

-- Every System Administrator role, default or hospital, holds every privilege.
INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, p.PrivilegeCode
FROM dbo.Roles r
CROSS JOIN dbo.Privileges p
WHERE r.RoleCode = N'ADMIN'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = p.PrivilegeCode);
GO

PRINT 'Roles belong to hospitals; codes and insurance have separate view and edit privileges';
GO

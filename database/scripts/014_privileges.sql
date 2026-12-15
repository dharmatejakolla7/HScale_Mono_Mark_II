-- HScale: user access control - the privilege list, privileges per role and extra privileges per user (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.Privileges', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Privileges
    (
        PrivilegeCode VARCHAR(40)   NOT NULL CONSTRAINT PK_Privileges PRIMARY KEY,
        PrivilegeName NVARCHAR(100) NOT NULL,
        Category      NVARCHAR(40)  NOT NULL,
        Description   NVARCHAR(300) NULL,
        SortOrder     INT           NOT NULL
    );
    PRINT 'Created table dbo.Privileges';
END
GO

MERGE dbo.Privileges AS target
USING (VALUES
    ('PATIENTS_ACCESS',        N'Can access patients',          N'Patients',            N'Find and open patient records.',                              10),
    ('PATIENTS_EDIT',          N'Can edit patients',            N'Patients',            N'Register patients and change their details.',                 20),
    ('PATIENTS_DELETE',        N'Can delete patients',          N'Patients',            N'Remove patient records.',                                     30),
    ('USERS_ACCESS',           N'Can access users',             N'Users',               N'Open Users & Roles and Hospitals, and view staff profiles.',  40),
    ('USERS_EDIT',             N'Can edit users',               N'Users',               N'Add users, change their details, hospitals and privileges.',  50),
    ('USERS_DELETE',           N'Can delete users',             N'Users',               N'Remove user accounts.',                                       60),
    ('USERS_RESET_PASSWORD',   N'Can reset password',           N'Users',               N'Set a temporary password for another user.',                  70),
    ('HOSPITALS_ADD',          N'Can add hospital',             N'Hospitals & imaging', N'Add hospitals and edit their details.',                       80),
    ('IMAGING_FACILITIES_ADD', N'Can add imaging facilities',   N'Hospitals & imaging', N'View, add and edit a hospital''s imaging centers and their modalities.', 90),
    ('ORDERS_ADD',             N'Can add orders',               N'Orders',              N'Place new orders.',                                           100),
    ('ORDERS_EDIT',            N'Can edit orders',              N'Orders',              N'Change existing orders.',                                     110),
    ('ORDERS_DELETE',          N'Can delete orders',            N'Orders',              N'Cancel or remove orders.',                                    120),
    ('DOCUMENTS_VIEW',         N'Can view documents',           N'Documents',           N'Open patient documents.',                                     130),
    ('DOCUMENTS_ADD',          N'Can add documents',            N'Documents',           N'Upload or attach documents.',                                 140),
    ('DOCUMENTS_DELETE',       N'Can delete documents',         N'Documents',           N'Remove documents.',                                           150)
) AS source (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
ON target.PrivilegeCode = source.PrivilegeCode
WHEN MATCHED THEN
    UPDATE SET PrivilegeName = source.PrivilegeName, Category = source.Category,
               Description = source.Description, SortOrder = source.SortOrder
WHEN NOT MATCHED THEN
    INSERT (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES (source.PrivilegeCode, source.PrivilegeName, source.Category, source.Description, source.SortOrder);
GO

IF OBJECT_ID(N'dbo.RolePrivileges', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.RolePrivileges
    (
        RoleId        INT          NOT NULL CONSTRAINT FK_RolePrivileges_Roles REFERENCES dbo.Roles (RoleId) ON DELETE CASCADE,
        PrivilegeCode VARCHAR(40)  NOT NULL CONSTRAINT FK_RolePrivileges_Privileges REFERENCES dbo.Privileges (PrivilegeCode),
        GrantedAt     DATETIME2(3) NOT NULL CONSTRAINT DF_RolePrivileges_GrantedAt DEFAULT SYSUTCDATETIME(),
        GrantedBy     INT          NULL CONSTRAINT FK_RolePrivileges_GrantedBy REFERENCES dbo.Users (UserId),
        CONSTRAINT PK_RolePrivileges PRIMARY KEY (RoleId, PrivilegeCode)
    );

    -- Starting privileges for the standard roles; administrators change them on the Roles screen.
    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT r.RoleId, m.PrivilegeCode
    FROM (VALUES
        (N'PHYSICIAN',  'PATIENTS_ACCESS'), (N'PHYSICIAN',  'PATIENTS_EDIT'), (N'PHYSICIAN', 'ORDERS_ADD'),
        (N'PHYSICIAN',  'ORDERS_EDIT'),     (N'PHYSICIAN',  'DOCUMENTS_VIEW'), (N'PHYSICIAN', 'DOCUMENTS_ADD'),
        (N'NURSE',      'PATIENTS_ACCESS'), (N'NURSE',      'PATIENTS_EDIT'), (N'NURSE',     'DOCUMENTS_VIEW'),
        (N'NURSE',      'DOCUMENTS_ADD'),
        (N'RECEPTION',  'PATIENTS_ACCESS'), (N'RECEPTION',  'PATIENTS_EDIT'), (N'RECEPTION', 'ORDERS_ADD'),
        (N'RECEPTION',  'DOCUMENTS_VIEW'),
        (N'PHARMACIST', 'PATIENTS_ACCESS'), (N'PHARMACIST', 'DOCUMENTS_VIEW'),
        (N'LAB',        'PATIENTS_ACCESS'), (N'LAB',        'DOCUMENTS_VIEW'), (N'LAB',       'DOCUMENTS_ADD'),
        (N'BILLING',    'PATIENTS_ACCESS'), (N'BILLING',    'DOCUMENTS_VIEW')
    ) AS m (RoleCode, PrivilegeCode)
    JOIN dbo.Roles r ON r.RoleCode = m.RoleCode;

    PRINT 'Created table dbo.RolePrivileges with starting privileges for the standard roles';
END
GO

-- The System Administrator role always holds every privilege, including ones added in later releases.
INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, p.PrivilegeCode
FROM dbo.Roles r
CROSS JOIN dbo.Privileges p
WHERE r.RoleCode = N'ADMIN'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = p.PrivilegeCode);
GO

IF OBJECT_ID(N'dbo.UserPrivileges', N'U') IS NULL
BEGIN
    -- Privileges given to one user on top of the ones their role brings.
    CREATE TABLE dbo.UserPrivileges
    (
        UserId        INT          NOT NULL CONSTRAINT FK_UserPrivileges_Users REFERENCES dbo.Users (UserId),
        PrivilegeCode VARCHAR(40)  NOT NULL CONSTRAINT FK_UserPrivileges_Privileges REFERENCES dbo.Privileges (PrivilegeCode),
        GrantedAt     DATETIME2(3) NOT NULL CONSTRAINT DF_UserPrivileges_GrantedAt DEFAULT SYSUTCDATETIME(),
        GrantedBy     INT          NULL CONSTRAINT FK_UserPrivileges_GrantedBy REFERENCES dbo.Users (UserId),
        CONSTRAINT PK_UserPrivileges PRIMARY KEY (UserId, PrivilegeCode)
    );
    PRINT 'Created table dbo.UserPrivileges';
END
GO

GRANT SELECT ON dbo.Privileges TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, DELETE ON dbo.RolePrivileges TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, DELETE ON dbo.UserPrivileges TO [$(APP_LOGIN)];
GO

PRINT 'Privileges are in place';
GO

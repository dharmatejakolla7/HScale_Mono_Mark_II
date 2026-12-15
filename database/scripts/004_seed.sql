-- HScale: reference data and the initial administrator (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

-- Default roles (HospitalId NULL once roles belong to hospitals, see 022). Roles.HospitalId does not exist on a new
-- database until 022 runs, and SQL Server compiles a whole batch first, so the filter on it is dynamic SQL.
DECLARE @DefaultsOnly NVARCHAR(100) =
    CASE WHEN COL_LENGTH(N'dbo.Roles', N'HospitalId') IS NULL THEN N'' ELSE N' AND target.HospitalId IS NULL' END;
DECLARE @Merge NVARCHAR(MAX) = N'
MERGE dbo.Roles AS target
USING (VALUES
    (N''ADMIN'',      N''System Administrator'', N''Full access to HScale configuration and users''),
    (N''PHYSICIAN'',  N''Physician'',            N''Clinical access to patients, orders and results''),
    (N''NURSE'',      N''Nurse'',                N''Clinical care, vitals and medication administration''),
    (N''RECEPTION'',  N''Front Desk'',           N''Patient registration and appointments''),
    (N''PHARMACIST'', N''Pharmacist'',           N''Prescription review and dispensing''),
    (N''LAB'',        N''Lab Technician'',       N''Laboratory orders and results''),
    (N''BILLING'',    N''Billing Officer'',      N''Invoices, payments and insurance claims'')
) AS source (RoleCode, RoleName, Description)
ON target.RoleCode = source.RoleCode' + @DefaultsOnly + N'
WHEN NOT MATCHED THEN
    INSERT (RoleCode, RoleName, Description) VALUES (source.RoleCode, source.RoleName, source.Description);';
EXEC sys.sp_executesql @Merge;
GO

DECLARE @AdminRoleId INT;
DECLARE @Lookup NVARCHAR(400) = N'SELECT @Id = RoleId FROM dbo.Roles WHERE RoleCode = N''ADMIN'''
    + CASE WHEN COL_LENGTH(N'dbo.Roles', N'HospitalId') IS NULL THEN N'' ELSE N' AND HospitalId IS NULL' END;
EXEC sys.sp_executesql @Lookup, N'@Id INT OUTPUT', @Id = @AdminRoleId OUTPUT;

IF NOT EXISTS (SELECT 1 FROM dbo.Users WHERE Username = N'HSCALEADMIN')
BEGIN
    INSERT INTO dbo.Users (Username, PasswordHash, DisplayName, RoleId, MustChangePassword)
    VALUES (N'HSCALEADMIN', N'$(ADMIN_HASH)', N'HScale Administrator', @AdminRoleId, 1);
    PRINT 'Created initial user HSCALEADMIN';
END
ELSE IF N'$(RESET_ADMIN)' = N'1'
BEGIN
    UPDATE dbo.Users
    SET PasswordHash = N'$(ADMIN_HASH)', IsActive = 1, FailedLoginCount = 0, LockoutUntil = NULL,
        MustChangePassword = 1, UpdatedAt = SYSUTCDATETIME()
    WHERE Username = N'HSCALEADMIN';
    PRINT 'Reset HSCALEADMIN password to the default';
END
ELSE
    PRINT 'User HSCALEADMIN already exists (use "npm run setup -- --reset-admin" to reset its password).';
GO

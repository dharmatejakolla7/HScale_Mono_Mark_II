-- HScale: deleting users and roles from the application (idempotent).
-- The application login gets EXECUTE on these procedures only, never DELETE on the tables, so every delete
-- goes through the rules below. Ownership chaining lets the procedures touch the tables they need.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/*
  Result: OK | NOT_FOUND | STALE | SELF | BUILT_IN | LAST_ADMIN
  Sign-in history (LoginAudit) is kept with its Username; only the link to the deleted row is cleared, as is
  LASTUPDATEUSERID on records this user last changed. The Users trigger writes the DELETED event with
  @ActorId as LASTUPDATEUSERID (read from SESSION_CONTEXT).
*/
CREATE OR ALTER PROCEDURE dbo.usp_Users_Delete
    @UserId  INT,
    @Version BINARY(8),
    @ActorId INT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @Result VARCHAR(20) = 'OK', @Username NVARCHAR(50), @RowVer BINARY(8),
            @IsSystemAdmin BIT, @IsActive BIT, @OwnTran BIT = 0;

    BEGIN TRY
        IF @@TRANCOUNT = 0
        BEGIN
            BEGIN TRAN;
            SET @OwnTran = 1;
        END

        -- IsSystemAdmin comes from 015_hospital_scoped_access.sql; read through dynamic SQL so this compiles first.
        SELECT @Username = u.Username, @RowVer = u.RowVer, @IsActive = u.IsActive
        FROM dbo.Users u WITH (UPDLOCK, HOLDLOCK)
        WHERE u.UserId = @UserId;
        IF COL_LENGTH(N'dbo.Users', N'IsSystemAdmin') IS NOT NULL
            EXEC sys.sp_executesql N'SELECT @Flag = IsSystemAdmin FROM dbo.Users WHERE UserId = @Id;',
                 N'@Id INT, @Flag BIT OUTPUT', @Id = @UserId, @Flag = @IsSystemAdmin OUTPUT;

        DECLARE @OtherAdmins INT = 1;
        IF @IsSystemAdmin = 1 AND @IsActive = 1
            EXEC sys.sp_executesql
                 N'SELECT @Count = COUNT(*) FROM dbo.Users WITH (UPDLOCK, HOLDLOCK) WHERE IsSystemAdmin = 1 AND IsActive = 1 AND UserId <> @Id;',
                 N'@Id INT, @Count INT OUTPUT', @Id = @UserId, @Count = @OtherAdmins OUTPUT;

        IF @Username IS NULL                SET @Result = 'NOT_FOUND';
        ELSE IF @RowVer <> @Version         SET @Result = 'STALE';
        ELSE IF @UserId = @ActorId          SET @Result = 'SELF';
        ELSE IF @Username = N'HSCALEADMIN'  SET @Result = 'BUILT_IN';
        ELSE IF @OtherAdmins = 0            SET @Result = 'LAST_ADMIN';

        IF @Result = 'OK'
        BEGIN
            -- Changes only bookkeeping columns, so the Users trigger writes no event for these rows.
            UPDATE dbo.Users SET LASTUPDATEUSERID = NULL WHERE LASTUPDATEUSERID = @UserId AND UserId <> @UserId;
            UPDATE dbo.Roles SET LASTUPDATEUSERID = NULL WHERE LASTUPDATEUSERID = @UserId;
            UPDATE dbo.LoginAudit SET UserId = NULL WHERE UserId = @UserId;
            -- Tables from 010_hospitals_facilities.sql; deferred name resolution lets this compile before they exist.
            DELETE FROM dbo.UserHospitals WHERE UserId = @UserId;
            UPDATE dbo.Hospitals SET LASTUPDATEUSERID = NULL WHERE LASTUPDATEUSERID = @UserId;
            UPDATE dbo.ImagingFacilities SET LASTUPDATEUSERID = NULL WHERE LASTUPDATEUSERID = @UserId;
            -- Tables from 014_privileges.sql.
            DELETE FROM dbo.UserPrivileges WHERE UserId = @UserId;
            UPDATE dbo.UserPrivileges SET GrantedBy = NULL WHERE GrantedBy = @UserId;
            UPDATE dbo.RolePrivileges SET GrantedBy = NULL WHERE GrantedBy = @UserId;

            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = @ActorId;
            DELETE FROM dbo.Users WHERE UserId = @UserId;
            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;

            IF @OwnTran = 1 COMMIT;
        END
        ELSE IF @OwnTran = 1
            ROLLBACK;
    END TRY
    BEGIN CATCH
        IF @OwnTran = 1 AND @@TRANCOUNT > 0 ROLLBACK;
        -- Pooled connections keep their session context, so never leave the actor set behind.
        EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
        THROW;
    END CATCH

    SELECT @Result AS Result, @Username AS Username;
END
GO

/* Result: OK | NOT_FOUND | STALE | PROTECTED | IN_USE */
CREATE OR ALTER PROCEDURE dbo.usp_Roles_Delete
    @RoleId  INT,
    @Version BINARY(8)
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @Result VARCHAR(20) = 'OK', @RoleCode NVARCHAR(30), @RoleName NVARCHAR(100),
            @RowVer BINARY(8), @UserCount INT = 0, @OwnTran BIT = 0;

    BEGIN TRY
        IF @@TRANCOUNT = 0
        BEGIN
            BEGIN TRAN;
            SET @OwnTran = 1;
        END

        SELECT @RoleCode = RoleCode, @RoleName = RoleName, @RowVer = RowVer
        FROM dbo.Roles WITH (UPDLOCK, HOLDLOCK)
        WHERE RoleId = @RoleId;

        -- Users holding the role as their main role or in any hospital. HOLDLOCK on the RoleId ranges also stops
        -- the role being assigned until we finish.
        SELECT @UserCount = COUNT(*)
        FROM (SELECT UserId FROM dbo.Users WITH (UPDLOCK, HOLDLOCK) WHERE RoleId = @RoleId
              UNION
              SELECT UserId FROM dbo.UserHospitals WITH (UPDLOCK, HOLDLOCK) WHERE RoleId = @RoleId) AS holders;

        IF @RoleCode IS NULL           SET @Result = 'NOT_FOUND';
        ELSE IF @RowVer <> @Version    SET @Result = 'STALE';
        ELSE IF @RoleCode = N'ADMIN'   SET @Result = 'PROTECTED';
        ELSE IF @UserCount > 0         SET @Result = 'IN_USE';

        IF @Result = 'OK'
        BEGIN
            DELETE FROM dbo.Roles WHERE RoleId = @RoleId;
            IF @OwnTran = 1 COMMIT;
        END
        ELSE IF @OwnTran = 1
            ROLLBACK;
    END TRY
    BEGIN CATCH
        IF @OwnTran = 1 AND @@TRANCOUNT > 0 ROLLBACK;
        THROW;
    END CATCH

    SELECT @Result AS Result, @RoleCode AS RoleCode, @RoleName AS RoleName, @UserCount AS UserCount;
END
GO

GRANT EXECUTE ON OBJECT::dbo.usp_Users_Delete TO [$(APP_LOGIN)];
GRANT EXECUTE ON OBJECT::dbo.usp_Roles_Delete TO [$(APP_LOGIN)];
GO

PRINT 'Delete procedures dbo.usp_Users_Delete and dbo.usp_Roles_Delete are in place';
GO

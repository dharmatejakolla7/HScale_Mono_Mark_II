-- HScale: remove the sample staff added by demo_users.sql (npm run setup -- --remove-demo-users).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

-- A demo account that appears in the sign-in audit trail is kept (deactivated) so the audit stays intact.
DELETE u
FROM dbo.Users u
WHERE u.Username LIKE N'DEMO.%'
  AND NOT EXISTS (SELECT 1 FROM dbo.LoginAudit a WHERE a.UserId = u.UserId);
PRINT CONCAT('Removed ', @@ROWCOUNT, ' demo users');

UPDATE dbo.Users
SET IsActive = 0, UpdatedAt = SYSUTCDATETIME()
WHERE Username LIKE N'DEMO.%' AND IsActive = 1;
IF @@ROWCOUNT > 0 PRINT 'Deactivated demo users referenced by the sign-in audit';
GO

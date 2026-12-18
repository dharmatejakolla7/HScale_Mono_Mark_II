'use strict';

const { sql, getPool } = require('../db/pool');

async function findForLogin(username) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Username', sql.NVarChar(50), username)
    .query(`
      SELECT UserId, Username, PasswordHash, IsActive,
             CAST(CASE WHEN LockoutUntil > SYSDATETIMEOFFSET() THEN 1 ELSE 0 END AS BIT) AS IsLockedOut
      FROM dbo.Users
      WHERE Username = @Username;`);
  return result.recordset[0] || null;
}

async function findProfileById(userId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      SELECT u.UserId, u.Username, u.DisplayName, u.Email, u.IsActive, u.MustChangePassword,
             u.LastLoginAt, u.PreviousLoginAt, u.PasswordChangedAt, r.RoleCode, r.RoleName
      FROM dbo.Users u
      JOIN dbo.Roles r ON r.RoleId = u.RoleId
      WHERE u.UserId = @UserId;`);
  const row = result.recordset[0];
  if (!row) return null;
  return {
    id: row.UserId,
    username: row.Username,
    displayName: row.DisplayName,
    email: row.Email,
    isActive: row.IsActive,
    mustChangePassword: row.MustChangePassword,
    lastLoginAt: row.LastLoginAt,
    previousLoginAt: row.PreviousLoginAt,
    passwordChangedAt: row.PasswordChangedAt,
    role: { code: row.RoleCode, name: row.RoleName },
  };
}

async function getPasswordHash(userId) {
  const pool = await getPool();
  const result = await pool.request().input('UserId', sql.Int, userId).query('SELECT PasswordHash FROM dbo.Users WHERE UserId = @UserId;');
  return result.recordset[0]?.PasswordHash ?? null;
}

/**
 * Stores a new password hash. mustChange = true for an administrator reset (the user picks their own at next
 * sign-in), false when users change their own. Also unlocks the account. Returns PasswordChangedAt, or null if
 * the user no longer exists. Touches only columns the Users trigger ignores, so no EVENT_QUEUE row is written.
 */
async function setPassword(userId, passwordHash, mustChange, actorId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .input('Hash', sql.NVarChar(100), passwordHash)
    .input('MustChange', sql.Bit, mustChange)
    .input('ActorId', sql.Int, actorId)
    .query(`
      DECLARE @Result TABLE (ChangedAt DATETIME2(3));
      UPDATE dbo.Users
      SET PasswordHash = @Hash, MustChangePassword = @MustChange, PasswordChangedAt = SYSDATETIMEOFFSET(),
          FailedLoginCount = 0, LockoutUntil = NULL, UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @ActorId
      OUTPUT inserted.PasswordChangedAt INTO @Result (ChangedAt)
      WHERE UserId = @UserId;
      SELECT ChangedAt FROM @Result;`);
  return result.recordset[0]?.ChangedAt ?? null;
}

/** Increments the failure counter; locks the account once it reaches maxAttempts. Returns true if now locked. */
async function registerFailure(userId, maxAttempts, lockoutMinutes) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .input('Max', sql.Int, maxAttempts)
    .input('Minutes', sql.Int, lockoutMinutes)
    // OUTPUT must go INTO a table variable: dbo.Users has a trigger, and SQL Server rejects a bare OUTPUT there.
    .query(`
      DECLARE @Result TABLE (IsLockedOut BIT);
      UPDATE dbo.Users
      SET FailedLoginCount = CASE WHEN FailedLoginCount + 1 >= @Max THEN 0 ELSE FailedLoginCount + 1 END,
          LockoutUntil     = CASE WHEN FailedLoginCount + 1 >= @Max
                                  THEN DATEADD(MINUTE, @Minutes, SYSDATETIMEOFFSET()) ELSE LockoutUntil END,
          UpdatedAt        = SYSDATETIMEOFFSET()
      OUTPUT CAST(CASE WHEN inserted.LockoutUntil > SYSDATETIMEOFFSET() THEN 1 ELSE 0 END AS BIT) INTO @Result (IsLockedOut)
      WHERE UserId = @UserId;
      SELECT IsLockedOut FROM @Result;`);
  return Boolean(result.recordset[0]?.IsLockedOut);
}

async function registerSuccess(userId) {
  const pool = await getPool();
  await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      UPDATE dbo.Users
      SET PreviousLoginAt  = LastLoginAt,
          LastLoginAt      = SYSDATETIMEOFFSET(),
          FailedLoginCount = 0,
          LockoutUntil     = NULL,
          UpdatedAt        = SYSDATETIMEOFFSET()
      WHERE UserId = @UserId;`);
}

async function logLoginAttempt({ userId, username, succeeded, failureReason, ipAddress, userAgent }) {
  const pool = await getPool();
  await pool
    .request()
    .input('UserId', sql.Int, userId ?? null)
    .input('Username', sql.NVarChar(50), String(username).slice(0, 50))
    .input('Succeeded', sql.Bit, succeeded)
    .input('FailureReason', sql.NVarChar(50), failureReason ?? null)
    .input('IpAddress', sql.NVarChar(45), ipAddress ? String(ipAddress).slice(0, 45) : null)
    .input('UserAgent', sql.NVarChar(400), userAgent ? String(userAgent).slice(0, 400) : null)
    .query(`
      INSERT INTO dbo.LoginAudit (UserId, Username, Succeeded, FailureReason, IpAddress, UserAgent)
      VALUES (@UserId, @Username, @Succeeded, @FailureReason, @IpAddress, @UserAgent);`);
}

module.exports = { findForLogin, findProfileById, registerFailure, registerSuccess, logLoginAttempt, getPasswordHash, setPassword };

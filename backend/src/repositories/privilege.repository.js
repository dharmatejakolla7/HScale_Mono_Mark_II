'use strict';

const { sql, getPool } = require('../db/pool');

async function listPrivileges() {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT PrivilegeCode, PrivilegeName, Category, Description
    FROM dbo.Privileges
    ORDER BY SortOrder, PrivilegeCode;`);
  return result.recordset.map((p) => ({ code: p.PrivilegeCode, name: p.PrivilegeName, category: p.Category, description: p.Description }));
}

/**
 * A user's access, scoped by hospital:
 *   { systemAdmin, byHospital: { [hospitalId]: [privilege codes] } }
 * A role gives its privileges only at the hospital where the user holds it; extra privileges are per hospital
 * too. A system administrator holds every privilege at every hospital. The main role (Users.RoleId) gives none.
 */
async function getAccess(userId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      SELECT IsSystemAdmin FROM dbo.Users WHERE UserId = @UserId;

      SELECT uh.HospitalId, rp.PrivilegeCode
      FROM dbo.UserHospitals uh JOIN dbo.RolePrivileges rp ON rp.RoleId = uh.RoleId
      WHERE uh.UserId = @UserId
      UNION
      SELECT up.HospitalId, up.PrivilegeCode FROM dbo.UserPrivileges up WHERE up.UserId = @UserId;

      SELECT HospitalId FROM dbo.Hospitals;
      SELECT PrivilegeCode FROM dbo.Privileges;`);
  const [userRows, grantRows, hospitalRows, privilegeRows] = result.recordsets;
  const systemAdmin = Boolean(userRows[0]?.IsSystemAdmin);
  const byHospital = {};
  if (systemAdmin) {
    const all = privilegeRows.map((p) => p.PrivilegeCode).sort();
    for (const h of hospitalRows) byHospital[h.HospitalId] = all;
  } else {
    for (const r of grantRows) (byHospital[r.HospitalId] ||= []).push(r.PrivilegeCode);
    for (const id of Object.keys(byHospital)) byHospital[id].sort();
  }
  return { systemAdmin, byHospital };
}

/**
 * For the Edit Privileges screen: per hospital the user belongs to, every privilege they hold there and where it
 * comes from. sources: { [hospitalId]: { [code]: [{ type: 'role', roleId, roleCode, roleName } | { type: 'user', grantedBy, grantedAt }] } }
 */
async function getUserPrivilegeSources(userId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      SELECT uh.HospitalId, rp.PrivilegeCode, 'role' AS SourceType, r.RoleId, r.RoleCode, r.RoleName,
             CAST(NULL AS NVARCHAR(100)) AS GrantedBy, CAST(NULL AS DATETIME2(3)) AS GrantedAt
      FROM dbo.UserHospitals uh
      JOIN dbo.Roles r ON r.RoleId = uh.RoleId
      JOIN dbo.RolePrivileges rp ON rp.RoleId = uh.RoleId
      WHERE uh.UserId = @UserId
      UNION ALL
      SELECT up.HospitalId, up.PrivilegeCode, 'user', NULL, NULL, NULL, g.DisplayName, up.GrantedAt
      FROM dbo.UserPrivileges up
      LEFT JOIN dbo.Users g ON g.UserId = up.GrantedBy
      WHERE up.UserId = @UserId;`);
  const out = {};
  for (const r of result.recordset) {
    const list = ((out[r.HospitalId] ||= {})[r.PrivilegeCode] ||= []);
    list.push(
      r.SourceType === 'user'
        ? { type: 'user', grantedBy: r.GrantedBy, grantedAt: r.GrantedAt }
        : { type: 'role', roleId: r.RoleId, roleCode: r.RoleCode, roleName: r.RoleName }
    );
  }
  return out;
}

async function getRolePrivileges(roleId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('RoleId', sql.Int, roleId)
    .query('SELECT PrivilegeCode FROM dbo.RolePrivileges WHERE RoleId = @RoleId ORDER BY PrivilegeCode;');
  return result.recordset.map((r) => r.PrivilegeCode);
}

/** Replaces a role's privileges with exactly `codes`, keeping GrantedAt/By on unchanged rows. */
async function setRolePrivileges(roleId, codes, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('RoleId', sql.Int, roleId)
    .input('Codes', sql.NVarChar(sql.MAX), JSON.stringify(codes))
    .input('ActorId', sql.Int, actorId)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      DECLARE @Wanted TABLE (PrivilegeCode VARCHAR(40) PRIMARY KEY);
      INSERT INTO @Wanted SELECT DISTINCT p.PrivilegeCode
      FROM OPENJSON(@Codes) WITH (code VARCHAR(40) '$') AS j JOIN dbo.Privileges p ON p.PrivilegeCode = j.code;
      DELETE t FROM dbo.RolePrivileges t
      WHERE t.RoleId = @RoleId AND NOT EXISTS (SELECT 1 FROM @Wanted w WHERE w.PrivilegeCode = t.PrivilegeCode);
      INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode, GrantedBy)
      SELECT @RoleId, w.PrivilegeCode, @ActorId FROM @Wanted w
      WHERE NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges t WHERE t.RoleId = @RoleId AND t.PrivilegeCode = w.PrivilegeCode);
      COMMIT;`);
}

/** Replaces a user's extra privileges at one hospital with exactly `codes`. */
async function setUserPrivileges(userId, hospitalId, codes, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('UserId', sql.Int, userId)
    .input('HospitalId', sql.Int, hospitalId)
    .input('Codes', sql.NVarChar(sql.MAX), JSON.stringify(codes))
    .input('ActorId', sql.Int, actorId)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      DECLARE @Wanted TABLE (PrivilegeCode VARCHAR(40) PRIMARY KEY);
      INSERT INTO @Wanted SELECT DISTINCT p.PrivilegeCode
      FROM OPENJSON(@Codes) WITH (code VARCHAR(40) '$') AS j JOIN dbo.Privileges p ON p.PrivilegeCode = j.code;
      DELETE t FROM dbo.UserPrivileges t
      WHERE t.UserId = @UserId AND t.HospitalId = @HospitalId
        AND NOT EXISTS (SELECT 1 FROM @Wanted w WHERE w.PrivilegeCode = t.PrivilegeCode);
      INSERT INTO dbo.UserPrivileges (UserId, HospitalId, PrivilegeCode, GrantedBy)
      SELECT @UserId, @HospitalId, w.PrivilegeCode, @ActorId FROM @Wanted w
      WHERE NOT EXISTS (SELECT 1 FROM dbo.UserPrivileges t
                        WHERE t.UserId = @UserId AND t.HospitalId = @HospitalId AND t.PrivilegeCode = w.PrivilegeCode);
      COMMIT;`);
}

/** Removes extra privileges a user holds at hospitals they no longer belong to. */
async function pruneUserPrivileges(userId) {
  const pool = await getPool();
  await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      DELETE up FROM dbo.UserPrivileges up
      WHERE up.UserId = @UserId
        AND NOT EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = up.UserId AND uh.HospitalId = up.HospitalId);`);
}

/**
 * Turns system administrator on or off. On: the user joins every hospital they are not in as System
 * Administrator. Off: every System Administrator membership is removed (keeping at least one hospital, which
 * becomes the main role), so no administrator access is left behind at any hospital.
 */
async function setSystemAdmin(userId, value, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('UserId', sql.Int, userId)
    .input('Value', sql.Bit, value)
    .input('ActorId', sql.Int, actorId)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      UPDATE dbo.Users SET IsSystemAdmin = @Value, UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @ActorId WHERE UserId = @UserId;
      -- Each hospital's own System Administrator role.
      DECLARE @AdminRoles TABLE (HospitalId INT PRIMARY KEY, RoleId INT);
      INSERT INTO @AdminRoles SELECT HospitalId, RoleId FROM dbo.Roles WHERE RoleCode = N'ADMIN' AND HospitalId IS NOT NULL;

      IF @Value = 1
          INSERT INTO dbo.UserHospitals (UserId, HospitalId, RoleId)
          SELECT @UserId, a.HospitalId, a.RoleId
          FROM @AdminRoles a
          WHERE NOT EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = @UserId AND uh.HospitalId = a.HospitalId);
      ELSE
      BEGIN
          DECLARE @MainCode NVARCHAR(30) = (SELECT r.RoleCode FROM dbo.Users u JOIN dbo.Roles r ON r.RoleId = u.RoleId WHERE u.UserId = @UserId);
          IF @MainCode = N'ADMIN' SET @MainCode = NULL;
          DECLARE @IsAdminRow TABLE (HospitalId INT PRIMARY KEY);
          INSERT INTO @IsAdminRow SELECT uh.HospitalId FROM dbo.UserHospitals uh JOIN @AdminRoles a ON a.RoleId = uh.RoleId WHERE uh.UserId = @UserId;
          -- Hospitals where the user is System Administrator: removed, except one kept with the main role (that
          -- hospital's copy of it) when they would otherwise belong to no hospital.
          IF NOT EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = @UserId AND uh.HospitalId NOT IN (SELECT HospitalId FROM @IsAdminRow))
             AND @MainCode IS NOT NULL
              UPDATE TOP (1) uh SET RoleId = r.RoleId
              FROM dbo.UserHospitals uh
              JOIN dbo.Roles r ON r.HospitalId = uh.HospitalId AND r.RoleCode = @MainCode
              WHERE uh.UserId = @UserId AND uh.HospitalId IN (SELECT HospitalId FROM @IsAdminRow);
          DELETE FROM @IsAdminRow;
          INSERT INTO @IsAdminRow SELECT uh.HospitalId FROM dbo.UserHospitals uh JOIN @AdminRoles a ON a.RoleId = uh.RoleId WHERE uh.UserId = @UserId;
          IF EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = @UserId AND uh.HospitalId NOT IN (SELECT HospitalId FROM @IsAdminRow))
              DELETE FROM dbo.UserHospitals WHERE UserId = @UserId AND HospitalId IN (SELECT HospitalId FROM @IsAdminRow);
          DELETE up FROM dbo.UserPrivileges up
          WHERE up.UserId = @UserId
            AND NOT EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = up.UserId AND uh.HospitalId = up.HospitalId);
      END
      COMMIT;`);
}

async function countActiveSystemAdmins(excludeUserId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('ExcludeUserId', sql.Int, excludeUserId)
    .query('SELECT COUNT(*) AS Total FROM dbo.Users WHERE IsSystemAdmin = 1 AND IsActive = 1 AND UserId <> @ExcludeUserId;');
  return result.recordset[0].Total;
}

module.exports = {
  listPrivileges,
  getAccess,
  getUserPrivilegeSources,
  getRolePrivileges,
  setRolePrivileges,
  setUserPrivileges,
  pruneUserPrivileges,
  setSystemAdmin,
  countActiveSystemAdmins,
};

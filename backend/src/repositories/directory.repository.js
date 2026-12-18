'use strict';

const { sql, getPool } = require('../db/pool');

const toDateOnly = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : null);
const toSqlDate = (value) => (value ? new Date(`${value}T00:00:00Z`) : null);

/**
 * Editable dbo.Users columns, keyed by the form/API field name. Adding a column to the user form means
 * adding it here (and its validation rule in admin.service.js); reads, inserts and updates follow.
 * roleCode is handled separately because it is stored as RoleId.
 */
const USER_COLUMNS = {
  isActive: { column: 'IsActive', type: sql.Bit },
  prefix: { column: 'Prefix', type: sql.NVarChar(20) },
  firstName: { column: 'FirstName', type: sql.NVarChar(100) },
  middleName: { column: 'MiddleName', type: sql.NVarChar(100) },
  lastName: { column: 'LastName', type: sql.NVarChar(100) },
  suffix: { column: 'Suffix', type: sql.NVarChar(20) },
  gender: { column: 'Gender', type: sql.NVarChar(10) },
  dateOfBirth: { column: 'DateOfBirth', type: sql.Date, isDate: true },
  maritalStatus: { column: 'MaritalStatus', type: sql.NVarChar(20) },
  nationality: { column: 'Nationality', type: sql.NVarChar(60) },
  preferredLanguage: { column: 'PreferredLanguage', type: sql.NVarChar(40) },
  npi: { column: 'NPI', type: sql.VarChar(10) },
  specialty: { column: 'Specialty', type: sql.NVarChar(100) },
  email: { column: 'Email', type: sql.NVarChar(256) },
  mobilePhone: { column: 'MobilePhone', type: sql.NVarChar(30) },
  workPhone: { column: 'WorkPhone', type: sql.NVarChar(30) },
  workPhoneExt: { column: 'WorkPhoneExt', type: sql.NVarChar(10) },
  emergencyContactName: { column: 'EmergencyContactName', type: sql.NVarChar(150) },
  emergencyContactRelationship: { column: 'EmergencyContactRelationship', type: sql.NVarChar(50) },
  emergencyContactPhone: { column: 'EmergencyContactPhone', type: sql.NVarChar(30) },
  addressLine1: { column: 'AddressLine1', type: sql.NVarChar(200) },
  addressLine2: { column: 'AddressLine2', type: sql.NVarChar(200) },
  city: { column: 'City', type: sql.NVarChar(100) },
  stateProvince: { column: 'StateProvince', type: sql.NVarChar(100) },
  postalCode: { column: 'PostalCode', type: sql.NVarChar(20) },
  country: { column: 'Country', type: sql.NVarChar(100) },
};

/** Editable dbo.Roles columns. RoleCode is fixed once created: the application identifies roles by it. */
const ROLE_COLUMNS = {
  name: { column: 'RoleName', type: sql.NVarChar(100) },
  description: { column: 'Description', type: sql.NVarChar(400) },
};

const toVersion = (rowVer) => Buffer.from(rowVer).toString('hex');
const fromVersion = (hex) => Buffer.from(hex, 'hex');

/** Adds `@f_<key>` parameters and returns `Column = @f_<key>` assignments for the given values. */
function bindColumns(request, columns, values) {
  return Object.entries(values).map(([key, value]) => {
    const col = columns[key];
    if (!col) throw new Error(`Unknown column key: ${key}`);
    request.input(`f_${key}`, col.type, col.isDate ? toSqlDate(value) : value);
    return `${col.column} = @f_${key}`;
  });
}

/* ---------- Roles ---------- */

/**
 * Roles with user counts. With hospitalId, that hospital's own roles and the users holding them there. Without,
 * the default roles (the ones a new hospital starts with); each count is of users holding a role with that code
 * at any of `countHospitalIds` (null = every hospital).
 */
async function listRoles({ hospitalId = null, countHospitalIds = null } = {}) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('HospitalId', sql.Int, hospitalId)
    .input('Scope', sql.NVarChar(sql.MAX), countHospitalIds ? JSON.stringify(countHospitalIds) : null)
    .query(`
      DECLARE @Hospitals TABLE (HospitalId INT PRIMARY KEY);
      IF @Scope IS NOT NULL INSERT INTO @Hospitals SELECT DISTINCT value FROM OPENJSON(@Scope);

      SELECT r.RoleId, r.HospitalId, r.RoleCode, r.RoleName, r.Description, r.CreatedAt,
             COUNT(DISTINCT holder.UserId) AS UserCount,
             COUNT(DISTINCT CASE WHEN holder.IsActive = 1 THEN holder.UserId END) AS ActiveCount,
             (SELECT COUNT(*) FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId) AS PrivilegeCount
      FROM dbo.Roles r
      LEFT JOIN (
          SELECT u.UserId, u.IsActive, hr.RoleCode, uh.HospitalId
          FROM dbo.UserHospitals uh
          JOIN dbo.Users u ON u.UserId = uh.UserId
          JOIN dbo.Roles hr ON hr.RoleId = uh.RoleId
          WHERE @Scope IS NULL OR uh.HospitalId IN (SELECT HospitalId FROM @Hospitals)
      ) AS holder ON holder.RoleCode = r.RoleCode AND (@HospitalId IS NULL OR holder.HospitalId = @HospitalId)
      WHERE (@HospitalId IS NULL AND r.HospitalId IS NULL) OR r.HospitalId = @HospitalId
      GROUP BY r.RoleId, r.HospitalId, r.RoleCode, r.RoleName, r.Description, r.CreatedAt
      ORDER BY r.RoleId;`);
  return result.recordset.map((r) => ({
    id: r.RoleId,
    hospitalId: r.HospitalId,
    code: r.RoleCode,
    name: r.RoleName,
    description: r.Description,
    createdAt: r.CreatedAt,
    userCount: r.UserCount,
    activeCount: r.ActiveCount,
    privilegeCount: r.PrivilegeCount,
  }));
}

/** Roles of each listed hospital, keyed by hospital id: [{ code, name }]. */
async function rolesByHospital(hospitalIds) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Scope', sql.NVarChar(sql.MAX), JSON.stringify(hospitalIds))
    .query(`
      SELECT RoleId, HospitalId, RoleCode, RoleName FROM dbo.Roles
      WHERE HospitalId IN (SELECT value FROM OPENJSON(@Scope))
      ORDER BY HospitalId, RoleId;`);
  const out = {};
  for (const r of result.recordset) (out[r.HospitalId] ||= []).push({ id: r.RoleId, code: r.RoleCode, name: r.RoleName });
  return out;
}

/** True when a role with this code exists: a default role, or (with hospitalId) one of that hospital's. */
async function roleExists(roleCode, hospitalId = null) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('RoleCode', sql.NVarChar(30), roleCode)
    .input('HospitalId', sql.Int, hospitalId)
    .query(`
      SELECT 1 AS Found FROM dbo.Roles
      WHERE RoleCode = @RoleCode AND ((@HospitalId IS NULL AND HospitalId IS NULL) OR HospitalId = @HospitalId);`);
  return result.recordset.length > 0;
}

async function getRoleForEdit(roleId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('RoleId', sql.Int, roleId)
    .query(`
      SELECT r.RoleId, r.HospitalId, h.HospitalName, r.RoleCode, r.RoleName, r.Description, r.CreatedAt, r.UpdatedAt, r.RowVer,
             COALESCE(upd.DisplayName, r.LASTUPDATEUSER) AS UpdatedByName,
             (SELECT COUNT(*)
              FROM (SELECT u.UserId FROM dbo.Users u WHERE u.RoleId = r.RoleId
                    UNION
                    SELECT uh.UserId FROM dbo.UserHospitals uh WHERE uh.RoleId = r.RoleId) AS holders) AS UserCount
      FROM dbo.Roles r
      LEFT JOIN dbo.Hospitals h ON h.HospitalId = r.HospitalId
      LEFT JOIN dbo.Users upd ON upd.UserId = r.LASTUPDATEUSERID
      WHERE r.RoleId = @RoleId;`);
  const r = result.recordset[0];
  if (!r) return null;
  return {
    id: r.RoleId,
    hospitalId: r.HospitalId,
    hospitalName: r.HospitalName,
    code: r.RoleCode,
    version: toVersion(r.RowVer),
    fields: { name: r.RoleName, description: r.Description },
    meta: { userCount: r.UserCount, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt, updatedBy: r.UpdatedByName },
  };
}

/** Adds a role to one hospital, or a default role when hospitalId is null. */
async function createRole(role, hospitalId, actorId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('HospitalId', sql.Int, hospitalId)
    .input('RoleCode', sql.NVarChar(30), role.code)
    .input('RoleName', sql.NVarChar(100), role.name)
    .input('Description', sql.NVarChar(400), role.description)
    .input('ActorId', sql.Int, actorId)
    .query(`
      INSERT INTO dbo.Roles (HospitalId, RoleCode, RoleName, Description, LASTUPDATEUSERID)
      VALUES (@HospitalId, @RoleCode, @RoleName, @Description, @ActorId);
      SELECT CAST(SCOPE_IDENTITY() AS INT) AS RoleId;`);
  return result.recordset[0].RoleId;
}

/** Applies changed role fields. Returns the new version, or null if the row changed since `version`. */
async function updateRole(roleId, changes, version, actorId) {
  const pool = await getPool();
  const request = pool
    .request()
    .input('RoleId', sql.Int, roleId)
    .input('Version', sql.Binary(8), fromVersion(version))
    .input('ActorId', sql.Int, actorId);
  const sets = bindColumns(request, ROLE_COLUMNS, changes);
  const result = await request.query(`
    DECLARE @Result TABLE (RowVer BINARY(8));
    UPDATE dbo.Roles
    SET ${[...sets, 'UpdatedAt = SYSDATETIMEOFFSET()', 'LASTUPDATEUSERID = @ActorId'].join(', ')}
    OUTPUT inserted.RowVer INTO @Result (RowVer)
    WHERE RoleId = @RoleId AND RowVer = @Version;
    SELECT RowVer FROM @Result;`);
  const row = result.recordset[0];
  return row ? toVersion(row.RowVer) : null;
}

/* ---------- Hospitals ---------- */

/** All hospitals, or only those in hospitalIds (an array). */
async function listHospitals(hospitalIds = null) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Scope', sql.NVarChar(sql.MAX), hospitalIds ? JSON.stringify(hospitalIds) : null)
    .query(`
      SELECT h.HospitalId, h.HospitalName, h.IssuerOfPatientId, h.City, h.StateProvince, h.IsActive,
             h.ContactName, h.ContactPhone,
             (SELECT COUNT(*) FROM dbo.UserHospitals uh WHERE uh.HospitalId = h.HospitalId) AS UserCount
      FROM dbo.Hospitals h
      WHERE @Scope IS NULL OR h.HospitalId IN (SELECT value FROM OPENJSON(@Scope))
      ORDER BY h.HospitalName;`);
  return result.recordset.map((h) => ({
    id: h.HospitalId,
    name: h.HospitalName,
    issuerOfPatientId: h.IssuerOfPatientId,
    city: h.City,
    stateProvince: h.StateProvince,
    isActive: h.IsActive,
    contactName: h.ContactName,
    contactPhone: h.ContactPhone,
    userCount: h.UserCount,
  }));
}

async function getUserMemberships(userId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      SELECT uh.HospitalId, h.HospitalName, h.IssuerOfPatientId, h.IsActive, r.RoleCode, r.RoleName
      FROM dbo.UserHospitals uh
      JOIN dbo.Hospitals h ON h.HospitalId = uh.HospitalId
      JOIN dbo.Roles r ON r.RoleId = uh.RoleId
      WHERE uh.UserId = @UserId
      ORDER BY h.HospitalName;`);
  return result.recordset.map((m) => ({
    hospitalId: m.HospitalId,
    hospitalName: m.HospitalName,
    issuerOfPatientId: m.IssuerOfPatientId,
    hospitalActive: m.IsActive,
    roleCode: m.RoleCode,
    roleName: m.RoleName,
  }));
}

/*
  Shared T-SQL that writes a user's memberships from @Memberships (JSON: [{hospitalId, roleCode}]) for @MemberUserId.
  THROW 50001 when a hospital or role in the list does not exist (removed while the form was open).
*/
const WRITE_MEMBERSHIPS_SQL = `
    INSERT INTO dbo.UserHospitals (UserId, HospitalId, RoleId)
    SELECT @MemberUserId, h.HospitalId, r.RoleId
    FROM OPENJSON(@Memberships) WITH (hospitalId INT '$.hospitalId', roleCode NVARCHAR(30) '$.roleCode') AS j
    JOIN dbo.Hospitals h ON h.HospitalId = j.hospitalId
    JOIN dbo.Roles r ON r.RoleCode = j.roleCode AND r.HospitalId = h.HospitalId;
    IF @@ROWCOUNT <> (SELECT COUNT(*) FROM OPENJSON(@Memberships))
        THROW 50001, N'MEMBERSHIP_REFERENCE', 1;`;

/* ---------- Users ---------- */

/**
 * Users for the Users screens, each with their memberships at the given hospitals (array of ids, or null for
 * all). Only users with at least one such membership are returned; roleCode filters on the role held there.
 */
async function listUsers(roleCode, hospitalIds = null) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('RoleCode', sql.NVarChar(30), roleCode)
    .input('Scope', sql.NVarChar(sql.MAX), hospitalIds ? JSON.stringify(hospitalIds) : null)
    .query(`
      DECLARE @Hospitals TABLE (HospitalId INT PRIMARY KEY);
      IF @Scope IS NOT NULL INSERT INTO @Hospitals SELECT DISTINCT value FROM OPENJSON(@Scope);

      SELECT u.UserId, u.Username, u.DisplayName, u.Prefix, u.FirstName, u.LastName,
             u.Email, u.MobilePhone, u.WorkPhone, u.WorkPhoneExt, u.City, u.StateProvince,
             u.IsActive, u.IsSystemAdmin, u.LastLoginAt,
             CAST(CASE WHEN u.LockoutUntil > SYSDATETIMEOFFSET() THEN 1 ELSE 0 END AS BIT) AS IsLockedOut,
             uh.HospitalId, h.HospitalName, r.RoleCode, r.RoleName
      FROM dbo.Users u
      JOIN dbo.UserHospitals uh ON uh.UserId = u.UserId
      JOIN dbo.Hospitals h ON h.HospitalId = uh.HospitalId
      JOIN dbo.Roles r ON r.RoleId = uh.RoleId
      WHERE (@Scope IS NULL OR uh.HospitalId IN (SELECT HospitalId FROM @Hospitals))
        AND (@RoleCode IS NULL OR r.RoleCode = @RoleCode)
      ORDER BY COALESCE(u.LastName, u.DisplayName), u.FirstName, u.Username, h.HospitalName;`);

  const byId = new Map();
  for (const u of result.recordset) {
    let user = byId.get(u.UserId);
    if (!user) {
      user = {
        id: u.UserId,
        username: u.Username,
        displayName: u.DisplayName,
        prefix: u.Prefix,
        firstName: u.FirstName,
        lastName: u.LastName,
        email: u.Email,
        mobilePhone: u.MobilePhone,
        workPhone: u.WorkPhone,
        workPhoneExt: u.WorkPhoneExt,
        city: u.City,
        stateProvince: u.StateProvince,
        isActive: u.IsActive,
        isSystemAdmin: u.IsSystemAdmin,
        isLockedOut: u.IsLockedOut,
        lastLoginAt: u.LastLoginAt,
        memberships: [],
      };
      byId.set(u.UserId, user);
    }
    user.memberships.push({ hospitalId: u.HospitalId, hospitalName: u.HospitalName, roleCode: u.RoleCode, roleName: u.RoleName });
  }
  return [...byId.values()];
}

/** A user's editable fields plus read-only account details. Never includes the password hash. */
async function getUserForEdit(userId) {
  const pool = await getPool();
  const columns = Object.values(USER_COLUMNS)
    .map((c) => `u.${c.column}`)
    .join(', ');
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      SELECT u.UserId, u.Username, u.DisplayName, u.RowVer, u.MustChangePassword, u.LastLoginAt, u.IsSystemAdmin,
             u.CreatedAt, u.UpdatedAt, r.RoleCode, r.RoleName, COALESCE(upd.DisplayName, u.LASTUPDATEUSER) AS UpdatedByName,
             CAST(CASE WHEN u.LockoutUntil > SYSDATETIMEOFFSET() THEN 1 ELSE 0 END AS BIT) AS IsLockedOut,
             ${columns}
      FROM dbo.Users u
      JOIN dbo.Roles r ON r.RoleId = u.RoleId
      LEFT JOIN dbo.Users upd ON upd.UserId = u.LASTUPDATEUSERID
      WHERE u.UserId = @UserId;`);
  const u = result.recordset[0];
  if (!u) return null;

  const fields = { roleCode: u.RoleCode, isSystemAdmin: u.IsSystemAdmin };
  for (const [key, col] of Object.entries(USER_COLUMNS)) {
    fields[key] = col.isDate ? toDateOnly(u[col.column]) : u[col.column];
  }
  return {
    id: u.UserId,
    username: u.Username,
    displayName: u.DisplayName,
    version: toVersion(u.RowVer),
    role: { code: u.RoleCode, name: u.RoleName },
    fields,
    memberships: await getUserMemberships(userId),
    account: {
      isLockedOut: u.IsLockedOut,
      mustChangePassword: u.MustChangePassword,
      lastLoginAt: u.LastLoginAt,
      createdAt: u.CreatedAt,
      updatedAt: u.UpdatedAt,
      updatedBy: u.UpdatedByName,
    },
  };
}

/**
 * Inserts a user with their hospital memberships in one transaction and returns the new UserId
 * (null when the primary role does not exist). LASTUPDATEUSERID is the administrator adding the user;
 * the Users trigger copies it into EVENT_QUEUE.
 */
async function createUser(u, actorId) {
  const pool = await getPool();
  const request = pool
    .request()
    .input('Username', sql.NVarChar(50), u.username)
    .input('PasswordHash', sql.NVarChar(100), u.passwordHash)
    .input('DisplayName', sql.NVarChar(100), u.displayName)
    .input('RoleCode', sql.NVarChar(30), u.roleCode)
    .input('ActorId', sql.Int, actorId)
    .input('Memberships', sql.NVarChar(sql.MAX), JSON.stringify(u.memberships));

  const keys = Object.keys(USER_COLUMNS);
  for (const key of keys) {
    const col = USER_COLUMNS[key];
    const value = u[key] ?? null;
    request.input(`f_${key}`, col.type, col.isDate ? toSqlDate(value) : value);
  }

  const result = await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;

    INSERT INTO dbo.Users
      (Username, PasswordHash, DisplayName, RoleId, MustChangePassword, LASTUPDATEUSERID,
       ${keys.map((k) => USER_COLUMNS[k].column).join(', ')})
    SELECT @Username, @PasswordHash, @DisplayName, r.RoleId, 1, @ActorId,
           ${keys.map((k) => `@f_${k}`).join(', ')}
    FROM dbo.Roles r
    WHERE r.RoleCode = @RoleCode AND r.HospitalId IS NULL;

    DECLARE @MemberUserId INT = CAST(SCOPE_IDENTITY() AS INT);
    IF @MemberUserId IS NULL
    BEGIN
        ROLLBACK;
        SELECT CAST(NULL AS INT) AS UserId;
        RETURN;
    END
    ${WRITE_MEMBERSHIPS_SQL}

    COMMIT;
    SELECT @MemberUserId AS UserId;`);
  return result.recordset[0]?.UserId ?? null;
}

/**
 * Applies changed user fields and, when `memberships` is given, replaces the user's hospital memberships,
 * all in one transaction. Returns the new version, or null if the row changed since `version`.
 * LASTUPDATEUSERID is set to the administrator, so the Users trigger records them on the UPDATED event;
 * a membership change also sets MembershipsUpdatedAt, so it produces that event even when no profile field changed.
 */
async function updateUser(userId, changes, displayName, version, actorId, memberships) {
  const pool = await getPool();
  const request = pool
    .request()
    .input('UserId', sql.Int, userId)
    .input('Version', sql.Binary(8), fromVersion(version))
    .input('ActorId', sql.Int, actorId);

  const { roleCode, ...columnChanges } = changes;
  const sets = bindColumns(request, USER_COLUMNS, columnChanges);
  if (roleCode !== undefined) {
    request.input('f_roleCode', sql.NVarChar(30), roleCode);
    sets.push('RoleId = (SELECT RoleId FROM dbo.Roles WHERE RoleCode = @f_roleCode AND HospitalId IS NULL)');
  }
  if (displayName !== undefined) {
    request.input('DisplayName', sql.NVarChar(100), displayName);
    sets.push('DisplayName = @DisplayName');
  }
  const replaceMemberships = memberships !== undefined;
  if (replaceMemberships) {
    request.input('Memberships', sql.NVarChar(sql.MAX), JSON.stringify(memberships));
    sets.push('MembershipsUpdatedAt = SYSDATETIMEOFFSET()');
  }

  // OUTPUT needs INTO here: dbo.Users has a trigger.
  const result = await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;

    DECLARE @Result TABLE (RowVer BINARY(8));
    UPDATE dbo.Users
    SET ${[...sets, 'UpdatedAt = SYSDATETIMEOFFSET()', 'LASTUPDATEUSERID = @ActorId'].join(', ')}
    OUTPUT inserted.RowVer INTO @Result (RowVer)
    WHERE UserId = @UserId AND RowVer = @Version;

    IF NOT EXISTS (SELECT 1 FROM @Result)
    BEGIN
        ROLLBACK;
        SELECT CAST(NULL AS BINARY(8)) AS RowVer;
        RETURN;
    END
    ${
      replaceMemberships
        ? `DELETE FROM dbo.UserHospitals WHERE UserId = @UserId;
    DECLARE @MemberUserId INT = @UserId;
    ${WRITE_MEMBERSHIPS_SQL}`
        : ''
    }

    COMMIT;
    SELECT RowVer FROM @Result;`);
  const row = result.recordset[0];
  return row?.RowVer ? toVersion(row.RowVer) : null;
}

async function countActiveAdmins(excludeUserId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('ExcludeUserId', sql.Int, excludeUserId)
    .query(`
      SELECT COUNT(*) AS Total
      FROM dbo.Users u
      JOIN dbo.Roles r ON r.RoleId = u.RoleId
      WHERE r.RoleCode = N'ADMIN' AND u.IsActive = 1 AND u.UserId <> @ExcludeUserId;`);
  return result.recordset[0].Total;
}

/** Runs dbo.usp_Users_Delete. result: OK | NOT_FOUND | STALE | SELF | BUILT_IN | LAST_ADMIN */
async function deleteUser(userId, version, actorId) {
  const pool = await getPool();
  const { recordset } = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .input('Version', sql.Binary(8), fromVersion(version))
    .input('ActorId', sql.Int, actorId)
    .execute('dbo.usp_Users_Delete');
  return { result: recordset[0].Result, username: recordset[0].Username };
}

/** Runs dbo.usp_Roles_Delete. result: OK | NOT_FOUND | STALE | PROTECTED | IN_USE */
async function deleteRole(roleId, version) {
  const pool = await getPool();
  const { recordset } = await pool
    .request()
    .input('RoleId', sql.Int, roleId)
    .input('Version', sql.Binary(8), fromVersion(version))
    .execute('dbo.usp_Roles_Delete');
  const r = recordset[0];
  return { result: r.Result, code: r.RoleCode, name: r.RoleName, userCount: r.UserCount };
}

module.exports = {
  listHospitals,
  USER_COLUMNS,
  deleteUser,
  deleteRole,
  ROLE_COLUMNS,
  listRoles,
  rolesByHospital,
  roleExists,
  getRoleForEdit,
  createRole,
  updateRole,
  listUsers,
  getUserForEdit,
  createUser,
  updateUser,
  countActiveAdmins,
};

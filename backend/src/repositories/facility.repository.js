'use strict';

const { sql, getPool } = require('../db/pool');

const toVersion = (rowVer) => Buffer.from(rowVer).toString('hex');
const fromVersion = (hex) => Buffer.from(hex, 'hex');

const ADDRESS_COLUMNS = {
  addressLine1: { column: 'AddressLine1', type: sql.NVarChar(200) },
  addressLine2: { column: 'AddressLine2', type: sql.NVarChar(200) },
  city: { column: 'City', type: sql.NVarChar(100) },
  stateProvince: { column: 'StateProvince', type: sql.NVarChar(100) },
  postalCode: { column: 'PostalCode', type: sql.NVarChar(20) },
  country: { column: 'Country', type: sql.NVarChar(100) },
};

const CONTACT_COLUMNS = {
  contactName: { column: 'ContactName', type: sql.NVarChar(150) },
  contactTitle: { column: 'ContactTitle', type: sql.NVarChar(100) },
  contactPhone: { column: 'ContactPhone', type: sql.NVarChar(30) },
  contactEmail: { column: 'ContactEmail', type: sql.NVarChar(256) },
};

/** Editable dbo.Hospitals columns, keyed by form/API field name. */
const HOSPITAL_COLUMNS = {
  name: { column: 'HospitalName', type: sql.NVarChar(200) },
  issuerOfPatientId: { column: 'IssuerOfPatientId', type: sql.NVarChar(64) },
  isActive: { column: 'IsActive', type: sql.Bit },
  ...ADDRESS_COLUMNS,
  ...CONTACT_COLUMNS,
};

/** Editable dbo.ImagingFacilities columns; modalities are stored in dbo.ImagingFacilityModalities. */
const FACILITY_COLUMNS = {
  name: { column: 'FacilityName', type: sql.NVarChar(200) },
  isActive: { column: 'IsActive', type: sql.Bit },
  ...ADDRESS_COLUMNS,
  ...CONTACT_COLUMNS,
};

const TABLES = {
  hospital: { table: 'dbo.Hospitals', key: 'HospitalId', columns: HOSPITAL_COLUMNS },
  facility: { table: 'dbo.ImagingFacilities', key: 'FacilityId', columns: FACILITY_COLUMNS },
};

function bind(request, columns, values) {
  return Object.keys(values).map((key) => {
    const col = columns[key];
    if (!col) throw new Error(`Unknown column key: ${key}`);
    request.input(`f_${key}`, col.type, values[key] ?? null);
    return key;
  });
}

async function getRecord(kind, id) {
  const { table, key, columns } = TABLES[kind];
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.Int, id)
    .query(`
      SELECT t.${key} AS Id, t.RowVer, t.CreatedAt, t.UpdatedAt, COALESCE(upd.DisplayName, t.LASTUPDATEUSER) AS UpdatedByName,
             ${Object.values(columns).map((c) => `t.${c.column}`).join(', ')}
      FROM ${table} t
      LEFT JOIN dbo.Users upd ON upd.UserId = t.LASTUPDATEUSERID
      WHERE t.${key} = @Id;`);
  const row = result.recordset[0];
  if (!row) return null;
  const fields = {};
  for (const [k, col] of Object.entries(columns)) fields[k] = row[col.column];
  return {
    id: row.Id,
    version: toVersion(row.RowVer),
    fields,
    meta: { createdAt: row.CreatedAt, updatedAt: row.UpdatedAt, updatedBy: row.UpdatedByName },
  };
}

/** `fixed`: further column values that are not form fields, as { Column: { type, value } }. */
async function insertRecord(kind, values, actorId, extraSql = '', extraInputs = () => {}, fixed = {}) {
  const { table, key, columns } = TABLES[kind];
  const pool = await getPool();
  const request = pool.request().input('ActorId', sql.Int, actorId);
  const keys = bind(request, columns, values);
  for (const [column, { type, value }] of Object.entries(fixed)) request.input(`x_${column}`, type, value);
  extraInputs(request);
  const fixedColumns = Object.keys(fixed);
  const result = await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;
    INSERT INTO ${table} (${[...keys.map((k) => columns[k].column), ...fixedColumns].join(', ')}, LASTUPDATEUSERID)
    VALUES (${[...keys.map((k) => `@f_${k}`), ...fixedColumns.map((c) => `@x_${c}`)].join(', ')}, @ActorId);
    DECLARE @NewId INT = CAST(SCOPE_IDENTITY() AS INT);
    ${extraSql}
    COMMIT;
    SELECT @NewId AS Id;`);
  return result.recordset[0].Id;
}

/** Returns the new version, or null if the row changed since `version` (or no longer exists). */
async function updateRecord(kind, id, changes, version, actorId, extraSql = '', extraInputs = () => {}) {
  const { table, key, columns } = TABLES[kind];
  const pool = await getPool();
  const request = pool
    .request()
    .input('Id', sql.Int, id)
    .input('Version', sql.Binary(8), fromVersion(version))
    .input('ActorId', sql.Int, actorId);
  const keys = bind(request, columns, changes);
  extraInputs(request);
  const sets = [...keys.map((k) => `${columns[k].column} = @f_${k}`), 'UpdatedAt = SYSDATETIMEOFFSET()', 'LASTUPDATEUSERID = @ActorId'];
  const result = await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;
    DECLARE @Result TABLE (RowVer BINARY(8));
    UPDATE ${table} SET ${sets.join(', ')}
    OUTPUT inserted.RowVer INTO @Result (RowVer)
    WHERE ${key} = @Id AND RowVer = @Version;
    IF NOT EXISTS (SELECT 1 FROM @Result)
    BEGIN
        ROLLBACK;
        SELECT CAST(NULL AS BINARY(8)) AS RowVer;
        RETURN;
    END
    DECLARE @NewId INT = @Id;
    ${extraSql}
    COMMIT;
    SELECT RowVer FROM @Result;`);
  const row = result.recordset[0];
  return row?.RowVer ? toVersion(row.RowVer) : null;
}

/* ---------- Hospitals ---------- */

async function getHospital(id) {
  const record = await getRecord('hospital', id);
  if (!record) return null;
  const pool = await getPool();
  const counts = await pool
    .request()
    .input('Id', sql.Int, id)
    .query(`
      SELECT COUNT(*) AS UserCount, COUNT(CASE WHEN u.IsActive = 1 THEN 1 END) AS ActiveCount
      FROM dbo.UserHospitals uh JOIN dbo.Users u ON u.UserId = uh.UserId
      WHERE uh.HospitalId = @Id;`);
  record.meta.userCount = counts.recordset[0].UserCount;
  record.meta.activeCount = counts.recordset[0].ActiveCount;
  return record;
}

const createHospital = (values, actorId) => insertRecord('hospital', values, actorId);
const updateHospital = (id, changes, version, actorId) => updateRecord('hospital', id, changes, version, actorId);

/* ---------- Modalities and imaging facilities ---------- */

async function listModalities() {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT ModalityCode, ModalityName FROM dbo.Modalities WHERE IsActive = 1 ORDER BY ModalityCode;`);
  return result.recordset.map((m) => ({ code: m.ModalityCode, name: m.ModalityName }));
}

/** The imaging centers of one hospital. */
async function listFacilities(hospitalId) {
  const pool = await getPool();
  const result = await pool.request().input('HospitalId', sql.Int, hospitalId).query(`
    SELECT f.FacilityId, f.FacilityName, f.City, f.StateProvince, f.Country, f.IsActive, f.ContactName, f.ContactPhone,
           STRING_AGG(fm.ModalityCode, ',') WITHIN GROUP (ORDER BY fm.ModalityCode) AS Modalities
    FROM dbo.ImagingFacilities f
    LEFT JOIN dbo.ImagingFacilityModalities fm ON fm.FacilityId = f.FacilityId
    WHERE f.HospitalId = @HospitalId
    GROUP BY f.FacilityId, f.FacilityName, f.City, f.StateProvince, f.Country, f.IsActive, f.ContactName, f.ContactPhone
    ORDER BY f.FacilityName;`);
  return result.recordset.map((f) => ({
    id: f.FacilityId,
    name: f.FacilityName,
    city: f.City,
    stateProvince: f.StateProvince,
    country: f.Country,
    isActive: f.IsActive,
    contactName: f.ContactName,
    contactPhone: f.ContactPhone,
    modalities: f.Modalities ? f.Modalities.split(',') : [],
  }));
}

async function getFacility(id) {
  const record = await getRecord('facility', id);
  if (!record) return null;
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.Int, id)
    .query(`
      SELECT ModalityCode FROM dbo.ImagingFacilityModalities WHERE FacilityId = @Id ORDER BY ModalityCode;
      SELECT f.HospitalId, h.HospitalName
      FROM dbo.ImagingFacilities f JOIN dbo.Hospitals h ON h.HospitalId = f.HospitalId
      WHERE f.FacilityId = @Id;`);
  const [modalityRows, hospitalRows] = result.recordsets;
  record.fields.modalities = modalityRows.map((r) => r.ModalityCode);
  record.hospitalId = hospitalRows[0]?.HospitalId ?? null;
  record.hospitalName = hospitalRows[0]?.HospitalName ?? null;
  return record;
}

// Rewrites the facility's modality rows from @Modalities (JSON array of codes) for @NewId.
const WRITE_MODALITIES_SQL = `
    DELETE FROM dbo.ImagingFacilityModalities WHERE FacilityId = @NewId;
    INSERT INTO dbo.ImagingFacilityModalities (FacilityId, ModalityCode)
    SELECT @NewId, m.ModalityCode
    FROM OPENJSON(@Modalities) WITH (code VARCHAR(16) '$') AS j
    JOIN dbo.Modalities m ON m.ModalityCode = j.code;`;

const modalityInput = (codes) => (request) => request.input('Modalities', sql.NVarChar(sql.MAX), JSON.stringify(codes ?? []));

function createFacility(hospitalId, values, actorId) {
  const { modalities, ...columns } = values;
  return insertRecord('facility', columns, actorId, WRITE_MODALITIES_SQL, modalityInput(modalities), {
    HospitalId: { type: sql.Int, value: hospitalId },
  });
}

function updateFacility(id, changes, version, actorId) {
  const { modalities, ...columns } = changes;
  const touchesModalities = modalities !== undefined;
  return updateRecord(
    'facility',
    id,
    columns,
    version,
    actorId,
    touchesModalities ? WRITE_MODALITIES_SQL : '',
    touchesModalities ? modalityInput(modalities) : () => {}
  );
}

module.exports = {
  HOSPITAL_COLUMNS,
  FACILITY_COLUMNS,
  getHospital,
  createHospital,
  updateHospital,
  listModalities,
  listFacilities,
  getFacility,
  createFacility,
  updateFacility,
};

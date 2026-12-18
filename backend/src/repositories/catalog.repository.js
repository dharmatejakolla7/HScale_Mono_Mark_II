'use strict';

const { sql, getPool } = require('../db/pool');

const toVersion = (rowVer) => Buffer.from(rowVer).toString('hex');
const fromVersion = (hex) => Buffer.from(hex, 'hex');

/**
 * Per-hospital lists, each in its own table. `columns` are the editable columns keyed by API field name;
 * `listColumns` are the ones the list screen shows; `order` sorts the list.
 */
const CATALOGS = {
  'procedure-codes': {
    table: 'dbo.ProcedureCodes',
    key: 'ProcedureCodeId',
    order: 'Code',
    uniqueIndex: 'UX_ProcedureCodes_Hospital_Code',
    columns: {
      code: { column: 'Code', type: sql.NVarChar(10) },
      codeSystem: { column: 'CodeSystem', type: sql.VarChar(10) },
      description: { column: 'Description', type: sql.NVarChar(300) },
      modalityCode: { column: 'ModalityCode', type: sql.VarChar(16) },
      bodyPart: { column: 'BodyPart', type: sql.NVarChar(60) },
      standardFee: { column: 'StandardFee', type: sql.Decimal(10, 2), isNumber: true },
      durationMinutes: { column: 'DurationMinutes', type: sql.Int },
      requiresContrast: { column: 'RequiresContrast', type: sql.Bit },
      isActive: { column: 'IsActive', type: sql.Bit },
    },
  },
  'diagnosis-codes': {
    table: 'dbo.DiagnosisCodes',
    key: 'DiagnosisCodeId',
    order: 'Code',
    uniqueIndex: 'UX_DiagnosisCodes_Hospital_Code',
    columns: {
      code: { column: 'Code', type: sql.NVarChar(10) },
      codeSystem: { column: 'CodeSystem', type: sql.VarChar(10) },
      description: { column: 'Description', type: sql.NVarChar(300) },
      category: { column: 'Category', type: sql.NVarChar(100) },
      isBillable: { column: 'IsBillable', type: sql.Bit },
      isActive: { column: 'IsActive', type: sql.Bit },
    },
  },
  'insurance-companies': {
    table: 'dbo.InsuranceCompanies',
    key: 'InsuranceCompanyId',
    order: 'CompanyName',
    uniqueIndex: 'UX_InsuranceCompanies_Hospital_Name',
    columns: {
      name: { column: 'CompanyName', type: sql.NVarChar(200) },
      payerId: { column: 'PayerId', type: sql.NVarChar(20) },
      payerType: { column: 'PayerType', type: sql.NVarChar(40) },
      phone: { column: 'Phone', type: sql.NVarChar(30) },
      fax: { column: 'Fax', type: sql.NVarChar(30) },
      email: { column: 'Email', type: sql.NVarChar(256) },
      website: { column: 'Website', type: sql.NVarChar(200) },
      addressLine1: { column: 'AddressLine1', type: sql.NVarChar(200) },
      addressLine2: { column: 'AddressLine2', type: sql.NVarChar(200) },
      city: { column: 'City', type: sql.NVarChar(100) },
      stateProvince: { column: 'StateProvince', type: sql.NVarChar(100) },
      postalCode: { column: 'PostalCode', type: sql.NVarChar(20) },
      country: { column: 'Country', type: sql.NVarChar(100) },
      contactName: { column: 'ContactName', type: sql.NVarChar(150) },
      contactPhone: { column: 'ContactPhone', type: sql.NVarChar(30) },
      contactEmail: { column: 'ContactEmail', type: sql.NVarChar(256) },
      claimFilingDays: { column: 'ClaimFilingDays', type: sql.Int },
      requiresPreauthorization: { column: 'RequiresPreauthorization', type: sql.Bit },
      notes: { column: 'Notes', type: sql.NVarChar(1000) },
      isActive: { column: 'IsActive', type: sql.Bit },
    },
  },
  'order-statuses': {
    table: 'dbo.OrderStatuses',
    key: 'OrderStatusId',
    order: 'SortOrder, StatusName',
    uniqueIndex: 'UX_OrderStatuses_Hospital_Code',
    columns: {
      code: { column: 'StatusCode', type: sql.NVarChar(20) },
      name: { column: 'StatusName', type: sql.NVarChar(60) },
      sortOrder: { column: 'SortOrder', type: sql.Int },
      color: { column: 'Color', type: sql.VarChar(10) },
      isFinal: { column: 'IsFinal', type: sql.Bit },
      isActive: { column: 'IsActive', type: sql.Bit },
    },
  },
  'order-priorities': {
    table: 'dbo.OrderPriorities',
    key: 'OrderPriorityId',
    order: 'SortOrder, PriorityName',
    uniqueIndex: 'UX_OrderPriorities_Hospital_Code',
    columns: {
      code: { column: 'PriorityCode', type: sql.NVarChar(20) },
      name: { column: 'PriorityName', type: sql.NVarChar(60) },
      sortOrder: { column: 'SortOrder', type: sql.Int },
      color: { column: 'Color', type: sql.VarChar(10) },
      isActive: { column: 'IsActive', type: sql.Bit },
    },
  },
};

function rowToFields(def, row) {
  const fields = {};
  for (const [k, col] of Object.entries(def.columns)) {
    const v = row[col.column];
    fields[k] = col.isNumber && v !== null && v !== undefined ? Number(v) : v;
  }
  return fields;
}

function bind(request, def, values) {
  return Object.keys(values).map((key) => {
    const col = def.columns[key];
    if (!col) throw new Error(`Unknown field: ${key}`);
    request.input(`f_${key}`, col.type, values[key] ?? null);
    return key;
  });
}

async function list(kind, hospitalId) {
  const def = CATALOGS[kind];
  const pool = await getPool();
  const cols = Object.values(def.columns).map((c) => `t.${c.column}`).join(', ');
  const result = await pool
    .request()
    .input('HospitalId', sql.Int, hospitalId)
    .query(`SELECT t.${def.key} AS Id, ${cols} FROM ${def.table} t WHERE t.HospitalId = @HospitalId ORDER BY ${def.order.split(', ').map((c) => `t.${c}`).join(', ')};`);
  return result.recordset.map((r) => ({ id: r.Id, ...rowToFields(def, r) }));
}

async function get(kind, id) {
  const def = CATALOGS[kind];
  const pool = await getPool();
  const cols = Object.values(def.columns).map((c) => `t.${c.column}`).join(', ');
  const result = await pool
    .request()
    .input('Id', sql.Int, id)
    .query(`
      SELECT t.${def.key} AS Id, t.HospitalId, h.HospitalName, t.RowVer, t.CreatedAt, t.UpdatedAt, COALESCE(upd.DisplayName, t.LASTUPDATEUSER) AS UpdatedByName, ${cols}
      FROM ${def.table} t
      JOIN dbo.Hospitals h ON h.HospitalId = t.HospitalId
      LEFT JOIN dbo.Users upd ON upd.UserId = t.LASTUPDATEUSERID
      WHERE t.${def.key} = @Id;`);
  const r = result.recordset[0];
  if (!r) return null;
  return {
    id: r.Id,
    hospitalId: r.HospitalId,
    hospitalName: r.HospitalName,
    version: toVersion(r.RowVer),
    fields: rowToFields(def, r),
    meta: { createdAt: r.CreatedAt, updatedAt: r.UpdatedAt, updatedBy: r.UpdatedByName },
  };
}

async function create(kind, hospitalId, values, actorId) {
  const def = CATALOGS[kind];
  const pool = await getPool();
  const request = pool.request().input('HospitalId', sql.Int, hospitalId).input('ActorId', sql.Int, actorId);
  const keys = bind(request, def, values);
  const result = await request.query(`
    INSERT INTO ${def.table} (HospitalId, ${keys.map((k) => def.columns[k].column).join(', ')}, LASTUPDATEUSERID)
    OUTPUT inserted.${def.key} AS Id
    VALUES (@HospitalId, ${keys.map((k) => `@f_${k}`).join(', ')}, @ActorId);`);
  return result.recordset[0].Id;
}

/** Returns the new version, or null if the row changed since `version` (or no longer exists). */
async function update(kind, id, changes, version, actorId) {
  const def = CATALOGS[kind];
  const pool = await getPool();
  const request = pool.request().input('Id', sql.Int, id).input('Version', sql.Binary(8), fromVersion(version)).input('ActorId', sql.Int, actorId);
  const keys = bind(request, def, changes);
  const sets = [...keys.map((k) => `${def.columns[k].column} = @f_${k}`), 'UpdatedAt = SYSDATETIMEOFFSET()', 'LASTUPDATEUSERID = @ActorId'];
  const result = await request.query(`
    UPDATE ${def.table} SET ${sets.join(', ')}
    OUTPUT inserted.RowVer
    WHERE ${def.key} = @Id AND RowVer = @Version;`);
  return result.recordset[0] ? toVersion(result.recordset[0].RowVer) : null;
}

/** Returns true when deleted, false if the row changed since `version` (or no longer exists). */
async function remove(kind, id, version) {
  const def = CATALOGS[kind];
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.Int, id)
    .input('Version', sql.Binary(8), fromVersion(version))
    .query(`DELETE FROM ${def.table} OUTPUT deleted.${def.key} WHERE ${def.key} = @Id AND RowVer = @Version;`);
  return result.recordset.length > 0;
}

module.exports = { CATALOGS, list, get, create, update, remove };

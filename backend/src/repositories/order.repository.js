'use strict';

const { sql, getPool } = require('../db/pool');
const { auditActorName } = require('./patient.repository');
const { toServerIso } = require('../utils/server-time');

const toVersion = (rowVer) => Buffer.from(rowVer).toString('hex');
const fromVersion = (hex) => Buffer.from(hex, 'hex');

const CUSTOM_SHORT = [1, 2, 3, 4, 5, 6, 7];
const CUSTOM_LONG = [8, 9, 10];

/** Editable dbo.Orders columns, keyed by API field name. */
const ORDER_COLUMNS = {
  accessionNumber: { column: 'AccessionNumber', type: sql.NVarChar(16) },
  visitId: { column: 'InternalVisitId', type: sql.BigInt },
  imagingCenterName: { column: 'ImagingCenterName', type: sql.NVarChar(200) },
  orderStatusId: { column: 'OrderStatusId', type: sql.Int },
  orderPriorityId: { column: 'OrderPriorityId', type: sql.Int },
  procedureCodeId: { column: 'ProcedureCodeId', type: sql.Int },
  diagnosisCodeId: { column: 'DiagnosisCodeId', type: sql.Int },
  orderDescription: { column: 'OrderDescription', type: sql.NVarChar(300) },
  orderDateTime: { column: 'OrderDateTime', type: sql.VarChar(40), isDateTime: true },
  studyDateTime: { column: 'StudyDateTime', type: sql.VarChar(40), isDateTime: true },
  history: { column: 'History', type: sql.NVarChar(4000) },
  comments: { column: 'Comments', type: sql.NVarChar(4000) },
  clinicalNotes: { column: 'ClinicalNotes', type: sql.NVarChar(sql.MAX) },
  chargePosted: { column: 'ChargePosted', type: sql.Bit },
  ...Object.fromEntries(CUSTOM_SHORT.map((n) => [`customField${n}`, { column: `CustomField${n}`, type: sql.NVarChar(400) }])),
  ...Object.fromEntries(CUSTOM_LONG.map((n) => [`customField${n}`, { column: `CustomField${n}`, type: sql.NVarChar(sql.MAX) }])),
};

/** Editable dbo.Visits columns, keyed by API field name. */
const VISIT_COLUMNS = {
  description: { column: 'VisitDescription', type: sql.NVarChar(400) },
  dateTime: { column: 'VisitDateTime', type: sql.VarChar(40), isDateTime: true },
  height: { column: 'Height', type: sql.Decimal(5, 1) },
  weight: { column: 'Weight', type: sql.Decimal(5, 1) },
  bp: { column: 'BP', type: sql.NVarChar(20) },
  patientClass: { column: 'PatientClass', type: sql.Char(1) },
};

const toNumber = (v) => (v === null || v === undefined ? null : Number(v));

function mapVisit(r) {
  return {
    id: Number(r.InternalVisitId),
    number: r.VisitNumber,
    description: r.VisitDescription,
    dateTime: toIso(r.VisitDateTime),
    height: toNumber(r.VisitHeight),
    weight: toNumber(r.VisitWeight),
    bp: r.VisitBP,
    patientClass: r.VisitPatientClass,
    version: r.VisitRowVer ? toVersion(r.VisitRowVer) : undefined,
  };
}

// Long text is left out of the list; it is loaded when an order is opened.
const LIST_EXCLUDED = new Set(['ClinicalNotes', 'History', 'Comments', ...CUSTOM_LONG.map((n) => `CustomField${n}`)]);

// Stored as UTC; sent as ISO strings.
const toIso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);

/**
 * People on an order (dbo.OrderProviders): key = API field, type = PlayerType, prefix/alias = column and table alias
 * in the order SELECT. 0 ordering physician, 1 reading physician, 2 lab technician, 3 imaging technologist.
 */
const PLAYERS = {
  orderingPhysician: { type: 0, prefix: 'Op', alias: 'op' },
  readingPhysician: { type: 1, prefix: 'Rp', alias: 'rp' },
  labTechnician: { type: 2, prefix: 'Lt', alias: 'lt' },
  imagingTechnologist: { type: 3, prefix: 'It', alias: 'it' },
};

function mapPlayer(r, prefix) {
  const label = r[`${prefix}Label`];
  return label
    ? { userId: r[`${prefix}UserId`], npi: r[`${prefix}NPI`], firstName: r[`${prefix}FirstName`], lastName: r[`${prefix}LastName`], middleName: r[`${prefix}MiddleName`], label }
    : null;
}

function mapOrder(r, columns) {
  const order = {
    id: Number(r.InternalOrderId),
    hospitalId: r.HospitalId,
    hospitalName: r.HospitalName,
    internalPatientId: Number(r.InternalPatientId),
    patientId: r.PatientId,
    issuerOfPatientId: r.IssuerOfPatientId,
    patientName: [r.LastName, r.FirstName].filter(Boolean).join(', '),
    patientDateOfBirth: r.DateOfBirth instanceof Date ? r.DateOfBirth.toISOString().slice(0, 10) : null,
    patientSex: r.Sex,
    statusCode: r.StatusCode,
    statusName: r.StatusName,
    statusColor: r.StatusColor,
    statusSort: r.StatusSort,
    statusIsFinal: r.StatusIsFinal,
    priorityName: r.PriorityName,
    priorityColor: r.PriorityColor,
    prioritySort: r.PrioritySort,
    procedureCode: r.ProcedureCode,
    procedureDescription: r.ProcedureDescription,
    modality: r.ModalityCode,
    diagnosisCode: r.DiagnosisCode,
    diagnosisDescription: r.DiagnosisDescription,
    createdAt: toIso(r.CreatedAt),
    createdBy: r.CreatedByName,
    updatedAt: toIso(r.UpdatedAt),
    updatedBy: r.UpdatedByName,
    result: r.ResultCount
      ? { count: r.ResultCount, status: r.ResultStatus, format: r.ResultFormat, dateTime: toIso(r.ResultDateTime) }
      : null,
    ...Object.fromEntries(Object.entries(PLAYERS).map(([key, pl]) => [key, mapPlayer(r, pl.prefix)])),
  };
  for (const [key, col] of Object.entries(columns)) {
    if (!(col.column in r)) continue;
    order[key] = col.isDateTime ? toIso(r[col.column]) : r[col.column];
  }
  order.visitId = r.VisitNumber ? Number(r.InternalVisitId) : null;
  order.visit = r.VisitNumber ? mapVisit(r) : null;
  return order;
}

const PLAYER_JOINS = Object.values(PLAYERS)
  .map((pl) => `  LEFT JOIN dbo.OrderProviders ${pl.alias} ON ${pl.alias}.InternalOrderId = o.InternalOrderId AND ${pl.alias}.PlayerType = ${pl.type}`)
  .join('\n');

const PLAYER_COLUMNS = Object.values(PLAYERS)
  .map(
    ({ alias: a, prefix: x }) => `${a}.UserId AS ${x}UserId, ${a}.NPI AS ${x}NPI, ${a}.FirstName AS ${x}FirstName, ${a}.LastName AS ${x}LastName, ${a}.MiddleName AS ${x}MiddleName,
       dbo.fn_OrderProviderLabel(${a}.LastName, ${a}.FirstName, ${a}.MiddleName, NULL) AS ${x}Label`
  )
  .join(',\n       ');

const SELECT_JOINS = `
  FROM dbo.Orders o
  JOIN dbo.Hospitals h ON h.HospitalId = o.HospitalId
  JOIN dbo.Patients p ON p.InternalPatientId = o.InternalPatientId
  JOIN dbo.OrderStatuses s ON s.OrderStatusId = o.OrderStatusId
  JOIN dbo.OrderPriorities pr ON pr.OrderPriorityId = o.OrderPriorityId
  LEFT JOIN dbo.ProcedureCodes pc ON pc.ProcedureCodeId = o.ProcedureCodeId
  LEFT JOIN dbo.DiagnosisCodes dc ON dc.DiagnosisCodeId = o.DiagnosisCodeId
  LEFT JOIN dbo.Users cu ON cu.UserId = o.CreatedBy
  LEFT JOIN dbo.Users uu ON uu.UserId = o.LASTUPDATEUSERID
  OUTER APPLY (
    SELECT TOP (1) r.ResultStatus, r.ResultFormat, r.ResultDateTime, COUNT(*) OVER () AS ResultCount
    FROM dbo.OrderResults r
    WHERE r.InternalOrderId = o.InternalOrderId
    ORDER BY r.ResultDateTime DESC, r.InternalResultId DESC
  ) res
${PLAYER_JOINS}
  LEFT JOIN dbo.Visits v ON v.InternalVisitId = o.InternalVisitId`;

const SELECT_LOOKUPS = `o.InternalOrderId, o.HospitalId, h.HospitalName, o.InternalPatientId, o.PatientId, o.IssuerOfPatientId,
       p.FirstName, p.LastName, p.DateOfBirth, p.Sex,
       s.StatusCode, s.StatusName, s.Color AS StatusColor, s.SortOrder AS StatusSort, s.IsFinal AS StatusIsFinal,
       pr.PriorityName, pr.Color AS PriorityColor, pr.SortOrder AS PrioritySort,
       pc.Code AS ProcedureCode, pc.Description AS ProcedureDescription, pc.ModalityCode,
       dc.Code AS DiagnosisCode, dc.Description AS DiagnosisDescription,
       o.CreatedAt, cu.DisplayName AS CreatedByName, o.UpdatedAt, COALESCE(uu.DisplayName, o.LASTUPDATEUSER) AS UpdatedByName,
       res.ResultStatus, res.ResultFormat, res.ResultDateTime, res.ResultCount,
       ${PLAYER_COLUMNS},
       v.VisitNumber, v.VisitDescription, v.VisitDateTime, v.Height AS VisitHeight, v.Weight AS VisitWeight, v.BP AS VisitBP,
       v.PatientClass AS VisitPatientClass, v.RowVer AS VisitRowVer`;

/** Orders at the given hospitals, newest first. `from`/`to` (UTC) limit OrderDateTime; `term` searches. */
/** An order written straight to dbo.Orders has a primary diagnosis but no OrderDiagnoses row yet. */
const primaryOnly = (o) => (o.diagnosisCodeId ? [{ id: o.diagnosisCodeId, code: o.diagnosisCode, description: o.diagnosisDescription, isActive: true }] : []);

/** The diagnosis codes of the given orders, primary first, as a Map of order id to [{ id, code, description, isActive }]. */
async function diagnosesFor(pool, orderIds) {
  const byOrder = new Map();
  if (!orderIds.length) return byOrder;
  const result = await pool
    .request()
    .input('Ids', sql.NVarChar(sql.MAX), JSON.stringify(orderIds))
    .query(`
      SELECT od.InternalOrderId, dc.DiagnosisCodeId AS Id, dc.Code, dc.Description, dc.IsActive
      FROM dbo.OrderDiagnoses od
      JOIN dbo.DiagnosisCodes dc ON dc.DiagnosisCodeId = od.DiagnosisCodeId
      WHERE od.InternalOrderId IN (SELECT CAST(value AS BIGINT) FROM OPENJSON(@Ids))
      ORDER BY od.InternalOrderId, od.SortOrder;`);
  for (const d of result.recordset) {
    const key = Number(d.InternalOrderId);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push({ id: d.Id, code: d.Code, description: d.Description, isActive: d.IsActive });
  }
  return byOrder;
}

/**
 * SQL that makes the order's diagnosis codes (@OrderId) exactly `ids`, in that order (first is the primary), in one
 * MERGE so the audit trigger sees a single change. undefined writes nothing; [] removes them all.
 */
function diagnosesSql(request, hospitalId, ids) {
  if (ids === undefined) return '';
  request.input('DiagHospitalId', sql.Int, hospitalId).input('DiagList', sql.NVarChar(sql.MAX), JSON.stringify(ids));
  return `
    MERGE dbo.OrderDiagnoses AS t
    USING (SELECT CAST(j.[key] AS INT) + 1 AS SortOrder, CAST(j.[value] AS INT) AS DiagnosisCodeId FROM OPENJSON(@DiagList) j) AS s
    ON t.InternalOrderId = @OrderId AND t.DiagnosisCodeId = s.DiagnosisCodeId
    WHEN MATCHED AND t.SortOrder <> s.SortOrder THEN UPDATE SET SortOrder = s.SortOrder
    WHEN NOT MATCHED BY TARGET THEN INSERT (InternalOrderId, HospitalId, DiagnosisCodeId, SortOrder) VALUES (@OrderId, @DiagHospitalId, s.DiagnosisCodeId, s.SortOrder)
    WHEN NOT MATCHED BY SOURCE AND t.InternalOrderId = @OrderId THEN DELETE;`;
}

async function listOrders({ hospitalIds, from, to, term, limit }) {
  const pool = await getPool();
  const listColumns = Object.fromEntries(Object.entries(ORDER_COLUMNS).filter(([, c]) => !LIST_EXCLUDED.has(c.column)));
  const cols = Object.values(listColumns).map((c) => `o.${c.column}`).join(', ');
  const result = await pool
    .request()
    .input('Scope', sql.NVarChar(sql.MAX), JSON.stringify(hospitalIds))
    .input('From', sql.DateTime2(0), from)
    .input('To', sql.DateTime2(0), to)
    .input('Term', sql.NVarChar(100), term || null)
    .input('Limit', sql.Int, limit)
    .query(`
      DECLARE @Like NVARCHAR(110) = CONCAT(N'%', @Term, N'%');
      SELECT TOP (@Limit) ${SELECT_LOOKUPS}, ${cols}
      ${SELECT_JOINS}
      WHERE o.HospitalId IN (SELECT value FROM OPENJSON(@Scope))
        AND (@From IS NULL OR o.OrderDateTime >= @From)
        AND (@To IS NULL OR o.OrderDateTime < @To)
        AND (@Term IS NULL OR o.AccessionNumber LIKE @Like OR o.PatientId LIKE @Like OR p.LastName LIKE @Like
             OR p.FirstName LIKE @Like OR CONCAT(p.LastName, N', ', p.FirstName) LIKE @Like
             OR o.OrderDescription LIKE @Like OR pc.Code LIKE @Like OR pc.Description LIKE @Like
             OR o.ImagingCenterName LIKE @Like
             OR EXISTS (SELECT 1 FROM dbo.OrderProviders sp WHERE sp.InternalOrderId = o.InternalOrderId
                        AND (sp.LastName LIKE @Like OR sp.FirstName LIKE @Like OR CONCAT(sp.LastName, N', ', sp.FirstName) LIKE @Like OR sp.NPI LIKE @Like))
             OR v.VisitNumber LIKE @Like)
      ORDER BY o.OrderDateTime DESC, o.InternalOrderId DESC;`);
  const rows = result.recordset.map((r) => mapOrder(r, listColumns));
  const byOrder = await diagnosesFor(pool, rows.map((o) => o.id));
  for (const o of rows) o.diagnoses = byOrder.get(o.id) || primaryOnly(o);
  return rows;
}

async function getOrder(id) {
  const pool = await getPool();
  const cols = Object.values(ORDER_COLUMNS).map((c) => `o.${c.column}`).join(', ');
  const result = await pool
    .request()
    .input('Id', sql.BigInt, id)
    .query(`SELECT ${SELECT_LOOKUPS}, o.RowVer, ${cols} ${SELECT_JOINS} WHERE o.InternalOrderId = @Id;`);
  const r = result.recordset[0];
  if (!r) return null;
  const order = { ...mapOrder(r, ORDER_COLUMNS), version: toVersion(r.RowVer) };
  order.diagnoses = (await diagnosesFor(pool, [order.id])).get(order.id) || primaryOnly(order);
  return order;
}

/** Date-times travel as text with the server's offset and are stored as DATETIMEOFFSET. */
const orderParam = (key) => (ORDER_COLUMNS[key].isDateTime ? `CAST(@f_${key} AS DATETIMEOFFSET(0))` : `@f_${key}`);
const visitParam = (key) => (VISIT_COLUMNS[key].isDateTime ? `CAST(@v_${key} AS DATETIMEOFFSET(0))` : `@v_${key}`);

function bind(request, values) {
  return Object.keys(values).map((key) => {
    const col = ORDER_COLUMNS[key];
    if (!col) throw new Error(`Unknown order field: ${key}`);
    request.input(`f_${key}`, col.type, col.isDateTime && values[key] ? toServerIso(values[key]) : values[key] ?? null);
    return key;
  });
}

/**
 * SQL that sets or removes the order's players for @OrderId in one MERGE. `players` maps a PLAYERS key to
 * null (remove), { userId } for an HScale user, or { lastName, firstName, middleName, npi } as free text;
 * keys left out are untouched. Empty or undefined writes nothing.
 */
function playersSql(request, players) {
  const entries = Object.entries(players || {}).filter(([key]) => PLAYERS[key]);
  if (!entries.length) return '';
  const rows = entries.map(([key, provider]) => {
    const n = PLAYERS[key].type;
    const own = provider && !provider.userId ? provider : {};
    request
      .input(`P${n}_User`, sql.Int, provider?.userId ?? null)
      .input(`P${n}_NPI`, sql.VarChar(10), own.npi ?? null)
      .input(`P${n}_First`, sql.NVarChar(100), own.firstName ?? null)
      .input(`P${n}_Last`, sql.NVarChar(100), own.lastName ?? null)
      .input(`P${n}_Middle`, sql.NVarChar(100), own.middleName ?? null);
    return `(CAST(${n} AS TINYINT), @P${n}_User, @P${n}_NPI, @P${n}_First, @P${n}_Last, @P${n}_Middle, ${provider ? 0 : 1})`;
  });
  return `
    MERGE dbo.OrderProviders AS t
    USING (VALUES ${rows.join(', ')}) AS s (PlayerType, UserId, NPI, FirstName, LastName, MiddleName, Remove)
    ON t.InternalOrderId = @OrderId AND t.PlayerType = s.PlayerType
    WHEN MATCHED AND s.Remove = 1 THEN DELETE
    WHEN MATCHED THEN UPDATE SET UserId = s.UserId, NPI = s.NPI, FirstName = s.FirstName, LastName = s.LastName, MiddleName = s.MiddleName, LASTUPDATEUSERID = @ActorId
    WHEN NOT MATCHED BY TARGET AND s.Remove = 0 THEN
        INSERT (InternalOrderId, PlayerType, UserId, NPI, FirstName, LastName, MiddleName, LASTUPDATEUSERID)
        VALUES (@OrderId, s.PlayerType, s.UserId, s.NPI, s.FirstName, s.LastName, s.MiddleName, @ActorId);`;
}

/** Binds the visit fields that are present in `fields` as @v_<key> and returns those keys. */
function bindVisit(request, fields) {
  return Object.keys(fields).map((key) => {
    const col = VISIT_COLUMNS[key];
    if (!col) throw new Error(`Unknown visit field: ${key}`);
    request.input(`v_${key}`, col.type, col.isDateTime && fields[key] ? toServerIso(fields[key]) : fields[key] ?? null);
    return key;
  });
}

/** One visit with its RowVer, or null. */
async function getVisit(id) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, id)
    .query(`SELECT InternalVisitId, HospitalId, InternalPatientId, VisitNumber, VisitDescription, VisitDateTime,
                   Height AS VisitHeight, Weight AS VisitWeight, BP AS VisitBP, PatientClass AS VisitPatientClass, RowVer AS VisitRowVer
            FROM dbo.Visits WHERE InternalVisitId = @Id;`);
  const r = result.recordset[0];
  return r ? { ...mapVisit(r), hospitalId: r.HospitalId, internalPatientId: Number(r.InternalPatientId) } : null;
}

/** A patient's visits at one hospital, newest first, each with how many orders it holds. */
async function listVisits(hospitalId, internalPatientId, limit = 50) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('HospitalId', sql.Int, hospitalId)
    .input('PatientId', sql.BigInt, internalPatientId)
    .input('Limit', sql.Int, limit)
    .query(`
      SELECT TOP (@Limit) v.InternalVisitId, v.VisitNumber, v.VisitDescription, v.VisitDateTime, v.Height AS VisitHeight,
             v.Weight AS VisitWeight, v.BP AS VisitBP, v.PatientClass AS VisitPatientClass, v.RowVer AS VisitRowVer,
             (SELECT COUNT(*) FROM dbo.Orders o WHERE o.InternalVisitId = v.InternalVisitId) AS OrderCount
      FROM dbo.Visits v
      WHERE v.HospitalId = @HospitalId AND v.InternalPatientId = @PatientId
      ORDER BY v.VisitDateTime DESC, v.InternalVisitId DESC;`);
  return result.recordset.map((r) => ({ ...mapVisit(r), orderCount: r.OrderCount }));
}

/**
 * Inserts an order (and its players, if given: see playersSql). They add no ORM event of their own. The patient's current PatientId and issuer are copied
 * from dbo.Patients in the same statement. A missing accessionNumber is left to the column default.
 * `visit`: { id } to join one of the patient's visits, or { fields } to open a new visit (its number is allocated
 * by the database). Returns the new id, or null if the patient is gone.
 */
async function createOrder(hospitalId, internalPatientId, values, actorId, players, visit = { fields: {} }, diagnoses) {
  const pool = await getPool();
  const request = pool.request().input('HospitalId', sql.Int, hospitalId).input('PatientKey', sql.BigInt, internalPatientId).input('ActorId', sql.Int, actorId);
  const keys = bind(request, values);
  let visitSql;
  if (visit.id) {
    request.input('VisitId', sql.BigInt, visit.id);
    visitSql = ''; // @VisitId is already bound as a parameter
  } else {
    const vkeys = bindVisit(request, visit.fields);
    visitSql = `
    DECLARE @NewVisit TABLE (InternalVisitId BIGINT);
    INSERT INTO dbo.Visits (HospitalId, InternalPatientId, ${vkeys.map((k) => `${VISIT_COLUMNS[k].column}, `).join('')}CreatedBy, LASTUPDATEUSERID)
    OUTPUT inserted.InternalVisitId INTO @NewVisit (InternalVisitId)
    SELECT @HospitalId, p.InternalPatientId, ${vkeys.map((k) => `${visitParam(k)}, `).join('')}@ActorId, @ActorId
    FROM dbo.Patients p WHERE p.InternalPatientId = @PatientKey;
    DECLARE @VisitId BIGINT = (SELECT InternalVisitId FROM @NewVisit);`;
  }
  // OUTPUT goes INTO a table variable: dbo.Orders has a trigger, which rules out a bare OUTPUT clause.
  const result = await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;${visitSql}
    DECLARE @New TABLE (InternalOrderId BIGINT);
    INSERT INTO dbo.Orders (HospitalId, InternalPatientId, PatientId, IssuerOfPatientId, InternalVisitId, ${keys.map((k) => ORDER_COLUMNS[k].column).join(', ')}, CreatedBy, LASTUPDATEUSERID)
    OUTPUT inserted.InternalOrderId INTO @New (InternalOrderId)
    SELECT @HospitalId, p.InternalPatientId, p.PatientId, p.IssuerOfPatientId, @VisitId, ${keys.map((k) => orderParam(k)).join(', ')}, @ActorId, @ActorId
    FROM dbo.Patients p WHERE p.InternalPatientId = @PatientKey;
    DECLARE @OrderId BIGINT = (SELECT InternalOrderId FROM @New);
    ${Object.keys(players || {}).length || diagnoses?.length ? `IF @OrderId IS NOT NULL\n    BEGIN\n        EXEC sp_set_session_context N'HScaleOrderCreate', @OrderId;\n        ${playersSql(request, players)}${diagnosesSql(request, hospitalId, diagnoses?.length ? diagnoses : undefined)}\n        EXEC sp_set_session_context N'HScaleOrderCreate', NULL;\n    END` : ''}
    COMMIT;
    SELECT @OrderId AS InternalOrderId;`);
  return result.recordset[0]?.InternalOrderId ? Number(result.recordset[0].InternalOrderId) : null;
}

/**
 * Applies changed order fields and/or players (`players`: see playersSql) in one transaction.
 * Returns the new version, or null if the order changed since `version` (or no longer exists).
 */
async function updateOrder(id, changes, version, actorId, players, visitUpdate = null, diagnoses, hospitalId = null) {
  const pool = await getPool();
  const request = pool.request().input('Id', sql.BigInt, id).input('Version', sql.Binary(8), fromVersion(version)).input('ActorId', sql.Int, actorId);
  const keys = bind(request, changes);
  // Only a player changing still bumps the row version, so a concurrent edit of the order is still detected.
  const sets = [...keys.map((k) => `${ORDER_COLUMNS[k].column} = ${orderParam(k)}`), 'UpdatedAt = SYSDATETIMEOFFSET()', 'LASTUPDATEUSERID = @ActorId'];
  let visitSql = '';
  if (visitUpdate?.mode === 'update') {
    // Edit the visit's details; a stale visit version rolls everything back like a stale order version does.
    const vkeys = bindVisit(request, visitUpdate.fields);
    request.input('VisitIdEdit', sql.BigInt, visitUpdate.id).input('VisitVersion', sql.Binary(8), fromVersion(visitUpdate.version));
    visitSql = `
    UPDATE dbo.Visits SET ${[...vkeys.map((k) => `${VISIT_COLUMNS[k].column} = ${visitParam(k)}`), 'UpdatedAt = SYSDATETIMEOFFSET()', 'LASTUPDATEUSERID = @ActorId'].join(', ')}
    WHERE InternalVisitId = @VisitIdEdit AND RowVer = @VisitVersion;
    IF @@ROWCOUNT = 0
    BEGIN
        ROLLBACK;
        SELECT CAST(NULL AS BINARY(8)) AS RowVer;
        RETURN;
    END`;
  } else if (visitUpdate?.mode === 'create') {
    // Legacy order without a visit: open one for the order's patient and link it.
    const vkeys = bindVisit(request, visitUpdate.fields);
    visitSql = `
    DECLARE @NewVisit TABLE (InternalVisitId BIGINT);
    INSERT INTO dbo.Visits (HospitalId, InternalPatientId, ${vkeys.map((k) => `${VISIT_COLUMNS[k].column}, `).join('')}CreatedBy, LASTUPDATEUSERID)
    OUTPUT inserted.InternalVisitId INTO @NewVisit (InternalVisitId)
    SELECT o.HospitalId, o.InternalPatientId, ${vkeys.map((k) => `${visitParam(k)}, `).join('')}@ActorId, @ActorId
    FROM dbo.Orders o WHERE o.InternalOrderId = @Id;`;
    sets.unshift('InternalVisitId = (SELECT InternalVisitId FROM @NewVisit)');
  }
  const result = await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;${visitSql}
    DECLARE @Result TABLE (RowVer BINARY(8));
    UPDATE dbo.Orders SET ${sets.join(', ')}
    OUTPUT inserted.RowVer INTO @Result (RowVer)
    WHERE InternalOrderId = @Id AND RowVer = @Version;
    IF NOT EXISTS (SELECT 1 FROM @Result)
    BEGIN
        ROLLBACK;
        SELECT CAST(NULL AS BINARY(8)) AS RowVer;
        RETURN;
    END
    DECLARE @OrderId BIGINT = @Id;
    ${playersSql(request, players)}${diagnosesSql(request, hospitalId, diagnoses)}
    COMMIT;
    SELECT RowVer FROM @Result;`);
  return result.recordset[0]?.RowVer ? toVersion(result.recordset[0].RowVer) : null;
}

/**
 * Users who can be picked as an ordering physician, matching any part of their name, user name or NPI, at the
 * given hospitals. Users with an NPI first.
 */
async function searchPhysicians(term, hospitalIds, limit = 15, userId = null) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Like', sql.NVarChar(110), term === null ? null : `%${term}%`)
    .input('UserId', sql.Int, userId)
    .input('Scope', sql.NVarChar(sql.MAX), JSON.stringify(hospitalIds))
    .input('Limit', sql.Int, limit)
    .query(`
      SELECT TOP (@Limit) u.UserId, u.Username, u.Prefix, u.FirstName, u.MiddleName, u.LastName, u.NPI, u.Specialty
      FROM dbo.Users u
      WHERE u.IsActive = 1
        AND EXISTS (SELECT 1 FROM dbo.UserHospitals uh WHERE uh.UserId = u.UserId AND uh.HospitalId IN (SELECT value FROM OPENJSON(@Scope)))
        AND (@UserId IS NULL OR u.UserId = @UserId)
        AND (@Like IS NULL OR u.LastName LIKE @Like OR u.FirstName LIKE @Like OR u.MiddleName LIKE @Like OR u.DisplayName LIKE @Like
             OR CONCAT(u.FirstName, N' ', u.LastName) LIKE @Like OR CONCAT(u.LastName, N', ', u.FirstName) LIKE @Like
             OR u.Username LIKE @Like OR u.NPI LIKE @Like)
      ORDER BY CASE WHEN u.NPI IS NULL THEN 1 ELSE 0 END, u.LastName, u.FirstName;`);
  return result.recordset.map((u) => ({
    userId: u.UserId,
    username: u.Username,
    prefix: u.Prefix,
    firstName: u.FirstName,
    middleName: u.MiddleName,
    lastName: u.LastName,
    npi: u.NPI,
    specialty: u.Specialty,
  }));
}

/**
 * Runs dbo.usp_Orders_Delete, which records the actor on the ORM^O01 event.
 * Returns { result: OK | NOT_FOUND | STALE, paths } — the order's document files, for the caller to remove.
 */
async function deleteOrder(id, version, actorId) {
  const pool = await getPool();
  const { recordsets } = await pool
    .request()
    .input('InternalOrderId', sql.BigInt, id)
    .input('Version', sql.Binary(8), fromVersion(version))
    .input('ActorId', sql.Int, actorId)
    .execute('dbo.usp_Orders_Delete');
  return { result: recordsets[0][0].Result, paths: (recordsets[1] || []).map((r) => r.DocumentPath) };
}

/** Statuses, priorities, active codes and imaging center names of one hospital, for the order form. */
async function getOrderLists(hospitalId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('HospitalId', sql.Int, hospitalId)
    .query(`
      SELECT OrderStatusId AS Id, StatusCode AS Code, StatusName AS Name, Color, SortOrder, IsFinal, IsActive
      FROM dbo.OrderStatuses WHERE HospitalId = @HospitalId ORDER BY SortOrder, StatusName;
      SELECT OrderPriorityId AS Id, PriorityCode AS Code, PriorityName AS Name, Color, SortOrder, IsActive
      FROM dbo.OrderPriorities WHERE HospitalId = @HospitalId ORDER BY SortOrder, PriorityName;
      SELECT ProcedureCodeId AS Id, Code, Description, ModalityCode, IsActive
      FROM dbo.ProcedureCodes WHERE HospitalId = @HospitalId ORDER BY Code;
      SELECT DiagnosisCodeId AS Id, Code, Description, IsActive
      FROM dbo.DiagnosisCodes WHERE HospitalId = @HospitalId ORDER BY Code;
      SELECT FacilityName AS Name, IsActive FROM dbo.ImagingFacilities WHERE HospitalId = @HospitalId ORDER BY FacilityName;`);
  const [statuses, priorities, procedures, diagnoses, centers] = result.recordsets;
  const lower = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.charAt(0).toLowerCase() + k.slice(1), v])));
  return {
    statuses: lower(statuses),
    priorities: lower(priorities),
    procedures: lower(procedures),
    diagnoses: lower(diagnoses),
    imagingCenters: lower(centers),
  };
}

/** The hospitals a patient is registered at or has visited. */
async function patientHospitalIds(internalPatientId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, internalPatientId)
    .query('SELECT HospitalId FROM dbo.PatientHospitals WHERE InternalPatientId = @Id;');
  return result.recordset.map((r) => r.HospitalId);
}

/* ---------- Results (dbo.OrderResults, written by the interface engine) ---------- */

function mapResult(r) {
  return {
    id: Number(r.InternalResultId),
    orderId: Number(r.InternalOrderId),
    status: r.ResultStatus,
    format: r.ResultFormat,
    title: r.ResultTitle,
    dateTime: toIso(r.ResultDateTime),
    physician: r.ResultingPhysician,
    sendingApplication: r.SendingApplication,
    sendingFacility: r.SendingFacility,
    receivedAt: toIso(r.ReceivedAt),
    pdfBytes: r.PdfBytes === null ? null : Number(r.PdfBytes),
    source: r.ResultSource,
    documentId: r.InternalDocumentId === null ? null : Number(r.InternalDocumentId),
    uploadedBy: r.ResultSource === 'MANUAL' ? r.UploadedByName : null,
  };
}

// Every query using these aliases dbo.OrderResults as r.
const RESULT_COLUMNS = `r.InternalResultId, r.InternalOrderId, r.ResultStatus, r.ResultFormat, r.ResultTitle, r.ResultDateTime,
       r.ResultingPhysician, r.SendingApplication, r.SendingFacility, r.ReceivedAt, r.ResultSource, r.InternalDocumentId,
       COALESCE(ru.DisplayName, r.LASTUPDATEUSER) AS UploadedByName,
       COALESCE(DATALENGTH(r.ResultPdf), (SELECT d.FileSizeBytes FROM dbo.OrderDocuments d WHERE d.InternalDocumentId = r.InternalDocumentId)) AS PdfBytes`;
const RESULT_FROM = 'dbo.OrderResults r LEFT JOIN dbo.Users ru ON ru.UserId = r.LASTUPDATEUSERID';

/** Every result of an order, newest first, with its text (PDF bytes are fetched separately). */
async function listResults(orderId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, orderId)
    .query(`SELECT ${RESULT_COLUMNS}, r.ResultText FROM ${RESULT_FROM} WHERE r.InternalOrderId = @Id
            ORDER BY r.ResultDateTime DESC, r.InternalResultId DESC;`);
  return result.recordset.map((r) => ({ ...mapResult(r), text: r.ResultText }));
}

/** One result with its PDF bytes (HL7) or its uploaded document's file path (manual report), or null. */
async function getResultPdf(resultId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, resultId)
    .query(`SELECT ${RESULT_COLUMNS}, r.ResultPdf, d.DocumentPath FROM ${RESULT_FROM}
            LEFT JOIN dbo.OrderDocuments d ON d.InternalDocumentId = r.InternalDocumentId
            WHERE r.InternalResultId = @Id;`);
  const r = result.recordset[0];
  return r ? { ...mapResult(r), pdf: r.ResultPdf, documentPath: r.DocumentPath } : null;
}

/* ---------- Order documents (files on disk; rows in dbo.OrderDocuments) ---------- */

const mapDocument = (d) => ({
  id: Number(d.InternalDocumentId),
  orderId: Number(d.InternalOrderId),
  type: d.DocumentType,
  title: d.DocumentTitle,
  fileName: d.OriginalFileName,
  mimeType: d.MimeType,
  sizeBytes: Number(d.FileSizeBytes),
  uploadedAt: toIso(d.UploadedAt),
  uploadedBy: d.UploadedByName,
  path: d.DocumentPath,
});

const DOCUMENT_SELECT = `SELECT d.InternalDocumentId, d.InternalOrderId, d.DocumentType, d.DocumentTitle, d.OriginalFileName, d.MimeType,
         d.FileSizeBytes, d.UploadedAt, d.DocumentPath, COALESCE(u.DisplayName, d.LASTUPDATEUSER) AS UploadedByName
  FROM dbo.OrderDocuments d LEFT JOIN dbo.Users u ON u.UserId = d.LASTUPDATEUSERID`;

async function listDocuments(orderId) {
  const pool = await getPool();
  const result = await pool.request().input('Id', sql.BigInt, orderId).query(`${DOCUMENT_SELECT} WHERE d.InternalOrderId = @Id ORDER BY d.UploadedAt DESC, d.InternalDocumentId DESC;`);
  return result.recordset.map(mapDocument);
}

async function getDocument(documentId) {
  const pool = await getPool();
  const result = await pool.request().input('Id', sql.BigInt, documentId).query(`${DOCUMENT_SELECT} WHERE d.InternalDocumentId = @Id;`);
  return result.recordset[0] ? mapDocument(result.recordset[0]) : null;
}

/**
 * Inserts the document; its trigger writes the ORU^R01 event (and, for a Report, the order result).
 * The order's hospital, patient and accession are copied in the same statement. A Report also moves an open
 * order to REPORTED, as a final HL7 result does. Returns the new id, or null if the order no longer exists.
 */
async function addDocument({ orderId, type, title, path, fileName, mimeType, sizeBytes, actorId }) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('OrderId', sql.BigInt, orderId)
    .input('Type', sql.NVarChar(50), type)
    .input('Title', sql.NVarChar(200), title)
    .input('Path', sql.NVarChar(400), path)
    .input('FileName', sql.NVarChar(255), fileName)
    .input('Mime', sql.VarChar(100), mimeType)
    .input('Size', sql.BigInt, sizeBytes)
    .input('ActorId', sql.Int, actorId)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      DECLARE @New TABLE (Id BIGINT);
      INSERT INTO dbo.OrderDocuments (InternalOrderId, HospitalId, InternalPatientId, AccessionNumber, DocumentType, DocumentTitle,
                                      DocumentPath, OriginalFileName, MimeType, FileSizeBytes, LASTUPDATEUSERID)
      OUTPUT inserted.InternalDocumentId INTO @New (Id)
      SELECT o.InternalOrderId, o.HospitalId, o.InternalPatientId, o.AccessionNumber, @Type, @Title, @Path, @FileName, @Mime, @Size, @ActorId
      FROM dbo.Orders o WHERE o.InternalOrderId = @OrderId;

      IF @Type = N'Report' AND EXISTS (SELECT 1 FROM @New)
          UPDATE o
          SET OrderStatusId = rs.OrderStatusId, UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @ActorId
          FROM dbo.Orders o
          JOIN dbo.OrderStatuses cur ON cur.OrderStatusId = o.OrderStatusId
          JOIN dbo.OrderStatuses rs ON rs.HospitalId = o.HospitalId AND rs.StatusCode = N'REPORTED' AND rs.IsActive = 1
          WHERE o.InternalOrderId = @OrderId AND cur.IsFinal = 0;
      COMMIT;
      SELECT Id FROM @New;`);
  return result.recordset[0] ? Number(result.recordset[0].Id) : null;
}

/** Runs dbo.usp_OrderDocuments_Delete. Returns the file path to remove, or null if the document was not found. */
async function deleteDocument(orderId, documentId, actorId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('InternalDocumentId', sql.BigInt, documentId)
    .input('InternalOrderId', sql.BigInt, orderId)
    .input('ActorId', sql.Int, actorId)
    .execute('dbo.usp_OrderDocuments_Delete');
  const r = result.recordset[0];
  return r.Result === 'OK' ? r.DocumentPath : null;
}

/* ---------- Study audit log (dbo.StudyAuditLog) ---------- */

/**
 * Writes one app-recorded event (views; data changes and results are written by triggers).
 * With `dedupeMinutes`, nothing is written when the same user logged the same event for the order that recently.
 */
async function addAuditEvent({ orderId, type, userId, detail = null, dedupeMinutes = 0 }) {
  const pool = await getPool();
  await pool
    .request()
    .input('Id', sql.BigInt, orderId)
    .input('Type', sql.VarChar(20), type)
    .input('UserId', sql.Int, userId)
    .input('Detail', sql.NVarChar(400), detail ? detail.slice(0, 400) : null)
    .input('Dedupe', sql.Int, dedupeMinutes)
    .query(`
      INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                     EventType, UserId, UserDisplayName, UserName, Detail)
      SELECT o.InternalOrderId, o.AccessionNumber, o.InternalPatientId, o.PatientId, o.HospitalId, h.HospitalName,
             @Type, @UserId, u.DisplayName, u.Username, @Detail
      FROM dbo.Orders o
      LEFT JOIN dbo.Hospitals h ON h.HospitalId = o.HospitalId
      LEFT JOIN dbo.Users u ON u.UserId = @UserId
      WHERE o.InternalOrderId = @Id
        AND (@Dedupe = 0 OR NOT EXISTS (
              SELECT 1 FROM dbo.StudyAuditLog a
              WHERE a.InternalOrderId = @Id AND a.EventType = @Type AND a.UserId = @UserId
                AND a.EventAt >= DATEADD(MINUTE, -@Dedupe, SYSDATETIMEOFFSET())));`);
}

/** The order's audit trail, oldest first. */
async function listAuditEvents(orderId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, orderId)
    .query(`
      SELECT AuditId, ChangeSetId, EventType, FieldName, OldValue, NewValue, HospitalId, HospitalName,
             UserId, UserDisplayName, UserName, Detail, EventAt
      FROM dbo.StudyAuditLog
      WHERE InternalOrderId = @Id
      ORDER BY EventAt, AuditId;`);
  return result.recordset.map((a) => ({
    id: Number(a.AuditId),
    changeSetId: a.ChangeSetId,
    type: a.EventType,
    column: a.FieldName,
    oldValue: a.OldValue,
    newValue: a.NewValue,
    hospitalId: a.HospitalId,
    hospitalName: a.HospitalName,
    userId: a.UserId,
    userName: auditActorName(a),
    detail: a.Detail,
    at: a.EventAt,
  }));
}

const searchPhysiciansById = (userId, hospitalIds) => searchPhysicians(null, hospitalIds, 1, userId);

module.exports = { PLAYERS, searchPhysicians, searchPhysiciansById, listDocuments, getDocument, addDocument, deleteDocument, addAuditEvent, listAuditEvents, listResults, getResultPdf, ORDER_COLUMNS, VISIT_COLUMNS, listVisits, getVisit, CUSTOM_SHORT, CUSTOM_LONG, listOrders, getOrder, createOrder, updateOrder, deleteOrder, getOrderLists, patientHospitalIds };

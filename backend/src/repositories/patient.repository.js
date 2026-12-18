'use strict';

const { sql, getPool } = require('../db/pool');

const toDateOnly = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : null);
const toSqlDate = (value) => (value ? new Date(`${value}T00:00:00Z`) : null);
const toVersion = (rowVer) => Buffer.from(rowVer).toString('hex');
const fromVersion = (hex) => Buffer.from(hex, 'hex');

/**
 * Editable dbo.Patients columns, keyed by form/API field name. Adding a patient field means a column in a
 * migration, an entry here, a rule in patient.service.js and the control in the patient form.
 */
const PATIENT_COLUMNS = {
  prefix: { column: 'Prefix', type: sql.NVarChar(20) },
  firstName: { column: 'FirstName', type: sql.NVarChar(100) },
  middleName: { column: 'MiddleName', type: sql.NVarChar(100) },
  lastName: { column: 'LastName', type: sql.NVarChar(100) },
  suffix: { column: 'Suffix', type: sql.NVarChar(20) },
  dateOfBirth: { column: 'DateOfBirth', type: sql.Date, isDate: true },
  sex: { column: 'Sex', type: sql.NVarChar(10) },
  maritalStatus: { column: 'MaritalStatus', type: sql.NVarChar(20) },
  race: { column: 'Race', type: sql.NVarChar(60) },
  ethnicity: { column: 'Ethnicity', type: sql.NVarChar(60) },
  preferredLanguage: { column: 'PreferredLanguage', type: sql.NVarChar(40) },
  interpreterRequired: { column: 'InterpreterRequired', type: sql.Bit },
  homePhone: { column: 'HomePhone', type: sql.NVarChar(30) },
  mobilePhone: { column: 'MobilePhone', type: sql.NVarChar(30) },
  workPhone: { column: 'WorkPhone', type: sql.NVarChar(30) },
  email: { column: 'Email', type: sql.NVarChar(256) },
  addressLine1: { column: 'AddressLine1', type: sql.NVarChar(200) },
  addressLine2: { column: 'AddressLine2', type: sql.NVarChar(200) },
  city: { column: 'City', type: sql.NVarChar(100) },
  stateProvince: { column: 'StateProvince', type: sql.NVarChar(100) },
  postalCode: { column: 'PostalCode', type: sql.NVarChar(20) },
  country: { column: 'Country', type: sql.NVarChar(100) },
  guarantorPrefix: { column: 'GuarantorPrefix', type: sql.NVarChar(20) },
  guarantorFirstName: { column: 'GuarantorFirstName', type: sql.NVarChar(100) },
  guarantorMiddleName: { column: 'GuarantorMiddleName', type: sql.NVarChar(100) },
  guarantorLastName: { column: 'GuarantorLastName', type: sql.NVarChar(100) },
  guarantorSuffix: { column: 'GuarantorSuffix', type: sql.NVarChar(20) },
  guarantorRelationship: { column: 'GuarantorRelationship', type: sql.NVarChar(50) },
  guarantorPhone: { column: 'GuarantorPhone', type: sql.NVarChar(30) },
  guarantorEmail: { column: 'GuarantorEmail', type: sql.NVarChar(256) },
  guarantorAddressLine1: { column: 'GuarantorAddressLine1', type: sql.NVarChar(200) },
  guarantorCity: { column: 'GuarantorCity', type: sql.NVarChar(100) },
  guarantorStateProvince: { column: 'GuarantorStateProvince', type: sql.NVarChar(100) },
  guarantorPostalCode: { column: 'GuarantorPostalCode', type: sql.NVarChar(20) },
  guarantorCountry: { column: 'GuarantorCountry', type: sql.NVarChar(100) },
  emergencyContactPrefix: { column: 'EmergencyContactPrefix', type: sql.NVarChar(20) },
  emergencyContactFirstName: { column: 'EmergencyContactFirstName', type: sql.NVarChar(100) },
  emergencyContactMiddleName: { column: 'EmergencyContactMiddleName', type: sql.NVarChar(100) },
  emergencyContactLastName: { column: 'EmergencyContactLastName', type: sql.NVarChar(100) },
  emergencyContactSuffix: { column: 'EmergencyContactSuffix', type: sql.NVarChar(20) },
  emergencyContactRelationship: { column: 'EmergencyContactRelationship', type: sql.NVarChar(50) },
  emergencyContactPhone: { column: 'EmergencyContactPhone', type: sql.NVarChar(30) },
  emergencyContactEmail: { column: 'EmergencyContactEmail', type: sql.NVarChar(256) },
  emergencyContactAddressLine1: { column: 'EmergencyContactAddressLine1', type: sql.NVarChar(200) },
  emergencyContactCity: { column: 'EmergencyContactCity', type: sql.NVarChar(100) },
  emergencyContactStateProvince: { column: 'EmergencyContactStateProvince', type: sql.NVarChar(100) },
  emergencyContactPostalCode: { column: 'EmergencyContactPostalCode', type: sql.NVarChar(20) },
  emergencyContactCountry: { column: 'EmergencyContactCountry', type: sql.NVarChar(100) },
  patientNotes: { column: 'PatientNotes', type: sql.NVarChar(4000) },
};

const scopeInput = (request, hospitalIds) =>
  request.input('Scope', sql.NVarChar(sql.MAX), hospitalIds ? JSON.stringify(hospitalIds) : null);

/** Patients linked to any of `hospitalIds` (null = all), optionally matching `term`. */
async function searchPatients({ term, hospitalIds, hospitalId, limit = 200 }) {
  const pool = await getPool();
  const request = pool.request().input('Term', sql.NVarChar(100), term || null).input('HospitalId', sql.Int, hospitalId ?? null).input('Limit', sql.Int, limit);
  scopeInput(request, hospitalIds);
  const result = await request.query(`
    DECLARE @Hospitals TABLE (HospitalId INT PRIMARY KEY);
    IF @Scope IS NOT NULL INSERT INTO @Hospitals SELECT DISTINCT value FROM OPENJSON(@Scope);
    DECLARE @Like NVARCHAR(110) = CONCAT(N'%', @Term, N'%');

    SELECT TOP (@Limit) p.InternalPatientId, p.PatientId, p.IssuerOfPatientId, p.Prefix, p.FirstName, p.MiddleName,
           p.LastName, p.DateOfBirth, p.Sex, p.MobilePhone, p.HomePhone, p.City, p.StateProvince, p.UpdatedAt,
           (SELECT STRING_AGG(h.HospitalName, N', ') WITHIN GROUP (ORDER BY h.HospitalName)
            FROM dbo.PatientHospitals ph JOIN dbo.Hospitals h ON h.HospitalId = ph.HospitalId
            WHERE ph.InternalPatientId = p.InternalPatientId
              AND (@Scope IS NULL OR ph.HospitalId IN (SELECT HospitalId FROM @Hospitals))) AS Hospitals,
           (SELECT COUNT(*) FROM dbo.PatientDocuments d WHERE d.InternalPatientId = p.InternalPatientId) AS DocumentCount
    FROM dbo.Patients p
    WHERE EXISTS (SELECT 1 FROM dbo.PatientHospitals ph
                  WHERE ph.InternalPatientId = p.InternalPatientId
                    AND (@Scope IS NULL OR ph.HospitalId IN (SELECT HospitalId FROM @Hospitals))
                    AND (@HospitalId IS NULL OR ph.HospitalId = @HospitalId))
      AND (@Term IS NULL
           OR p.PatientId LIKE @Like OR p.LastName LIKE @Like OR p.FirstName LIKE @Like
           OR CONCAT(p.FirstName, N' ', p.LastName) LIKE @Like OR CONCAT(p.LastName, N', ', p.FirstName) LIKE @Like
           OR p.MobilePhone LIKE @Like OR p.HomePhone LIKE @Like OR p.Email LIKE @Like
           OR CONVERT(CHAR(10), p.DateOfBirth, 23) = @Term)
    ORDER BY p.LastName, p.FirstName, p.InternalPatientId;`);
  return result.recordset.map((p) => ({
    id: Number(p.InternalPatientId),
    patientId: p.PatientId,
    issuerOfPatientId: p.IssuerOfPatientId,
    prefix: p.Prefix,
    firstName: p.FirstName,
    middleName: p.MiddleName,
    lastName: p.LastName,
    dateOfBirth: toDateOnly(p.DateOfBirth),
    sex: p.Sex,
    mobilePhone: p.MobilePhone,
    homePhone: p.HomePhone,
    city: p.City,
    stateProvince: p.StateProvince,
    hospitals: p.Hospitals,
    documentCount: p.DocumentCount,
    updatedAt: p.UpdatedAt,
  }));
}

/**
 * Counts for the dashboard over the patients linked to `hospitalIds` (null = all): total, registered today and
 * documents. "Today" is the server's local day, matched against the UTC CreatedAt.
 */
async function patientStats(hospitalIds) {
  const pool = await getPool();
  const request = pool.request();
  scopeInput(request, hospitalIds);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  request.input('TodayStartUtc', sql.DateTime2(3), start);
  const result = await request.query(`
    DECLARE @Hospitals TABLE (HospitalId INT PRIMARY KEY);
    IF @Scope IS NOT NULL INSERT INTO @Hospitals SELECT DISTINCT value FROM OPENJSON(@Scope);
    WITH Visible AS (
        SELECT p.InternalPatientId, p.CreatedAt
        FROM dbo.Patients p
        WHERE EXISTS (SELECT 1 FROM dbo.PatientHospitals ph
                      WHERE ph.InternalPatientId = p.InternalPatientId
                        AND (@Scope IS NULL OR ph.HospitalId IN (SELECT HospitalId FROM @Hospitals)))
    )
    SELECT (SELECT COUNT(*) FROM Visible) AS Total,
           (SELECT COUNT(*) FROM Visible WHERE CreatedAt >= @TodayStartUtc) AS Today,
           (SELECT COUNT(*) FROM dbo.PatientDocuments d WHERE d.InternalPatientId IN (SELECT InternalPatientId FROM Visible)) AS Documents;`);
  const r = result.recordset[0];
  return { total: r.Total, registeredToday: r.Today, documents: r.Documents };
}

async function getPatient(internalPatientId) {
  const pool = await getPool();
  const columns = Object.values(PATIENT_COLUMNS).map((c) => `p.${c.column}`).join(', ');
  const result = await pool
    .request()
    .input('Id', sql.BigInt, internalPatientId)
    .query(`
      SELECT p.InternalPatientId, p.PatientId, p.IssuerOfPatientId, p.RowVer, p.CreatedAt, p.UpdatedAt,
             p.LASTUPDATEUSERID, COALESCE(upd.DisplayName, p.LASTUPDATEUSER) AS UpdatedByName, ${columns}
      FROM dbo.Patients p
      LEFT JOIN dbo.Users upd ON upd.UserId = p.LASTUPDATEUSERID
      WHERE p.InternalPatientId = @Id;

      SELECT ph.HospitalId, h.HospitalName, h.IssuerOfPatientId, ph.LinkedAt
      FROM dbo.PatientHospitals ph JOIN dbo.Hospitals h ON h.HospitalId = ph.HospitalId
      WHERE ph.InternalPatientId = @Id
      ORDER BY h.HospitalName;

      SELECT pi.InternalPatientInsuranceId, pi.RowVer, pi.InsuranceCompanyId, ic.CompanyName, ic.HospitalId, pi.InsuranceLevel,
             pi.PolicyNumber, pi.GroupNumber, pi.PlanName, pi.SubscriberRelationship, pi.SubscriberBirthDate,
             pi.SubscriberPrefix, pi.SubscriberFirstName, pi.SubscriberMiddleName, pi.SubscriberLastName, pi.SubscriberSuffix, pi.SubscriberAddressLine1, pi.SubscriberCity, pi.SubscriberStateProvince, pi.SubscriberPostalCode, pi.SubscriberCountry,
             pi.EffectiveDate, pi.ExpirationDate, pi.IsActive, pi.Notes, pi.UpdatedAt
      FROM dbo.PatientInsurances pi JOIN dbo.InsuranceCompanies ic ON ic.InsuranceCompanyId = pi.InsuranceCompanyId
      WHERE pi.InternalPatientId = @Id
      ORDER BY pi.IsActive DESC, CASE pi.InsuranceLevel WHEN N'Primary' THEN 1 WHEN N'Secondary' THEN 2 WHEN N'Tertiary' THEN 3 ELSE 4 END,
               pi.InternalPatientInsuranceId;`);
  const [rows, links, policies] = result.recordsets;
  const p = rows[0];
  if (!p) return null;
  const fields = {};
  for (const [key, col] of Object.entries(PATIENT_COLUMNS)) fields[key] = col.isDate ? toDateOnly(p[col.column]) : p[col.column];
  return {
    id: Number(p.InternalPatientId),
    patientId: p.PatientId,
    issuerOfPatientId: p.IssuerOfPatientId,
    version: toVersion(p.RowVer),
    fields,
    hospitals: links.map((l) => ({ hospitalId: l.HospitalId, hospitalName: l.HospitalName, issuerOfPatientId: l.IssuerOfPatientId, linkedAt: l.LinkedAt })),
    insurances: policies.map(mapInsurance),
    meta: { createdAt: p.CreatedAt, updatedAt: p.UpdatedAt, updatedBy: p.UpdatedByName },
  };
}

const mapInsurance = (r) => ({
  id: Number(r.InternalPatientInsuranceId),
  version: toVersion(r.RowVer),
  insuranceCompanyId: r.InsuranceCompanyId,
  companyName: r.CompanyName,
  hospitalId: r.HospitalId,
  level: r.InsuranceLevel,
  policyNumber: r.PolicyNumber,
  groupNumber: r.GroupNumber,
  planName: r.PlanName,
  subscriberRelationship: r.SubscriberRelationship,
  subscriberPrefix: r.SubscriberPrefix,
  subscriberFirstName: r.SubscriberFirstName,
  subscriberMiddleName: r.SubscriberMiddleName,
  subscriberLastName: r.SubscriberLastName,
  subscriberSuffix: r.SubscriberSuffix,
  subscriberAddressLine1: r.SubscriberAddressLine1,
  subscriberCity: r.SubscriberCity,
  subscriberStateProvince: r.SubscriberStateProvince,
  subscriberPostalCode: r.SubscriberPostalCode,
  subscriberCountry: r.SubscriberCountry,
  subscriberBirthDate: toDateOnly(r.SubscriberBirthDate),
  effectiveDate: toDateOnly(r.EffectiveDate),
  expirationDate: toDateOnly(r.ExpirationDate),
  isActive: r.IsActive,
  notes: r.Notes,
  updatedAt: r.UpdatedAt,
});

/** Insurance companies by id (for validating a policy), with the hospital each belongs to. */
async function getInsurers(ids) {
  if (!ids.length) return [];
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
    .query(`SELECT InsuranceCompanyId, HospitalId, CompanyName, IsActive FROM dbo.InsuranceCompanies
            WHERE InsuranceCompanyId IN (SELECT value FROM OPENJSON(@Ids));`);
  return result.recordset.map((r) => ({ id: r.InsuranceCompanyId, hospitalId: r.HospitalId, name: r.CompanyName, isActive: r.IsActive }));
}

/** Active insurance companies at `hospitalIds` (null = all hospitals), for the policy pickers. */
async function listInsurers(hospitalIds) {
  const pool = await getPool();
  const request = pool.request();
  scopeInput(request, hospitalIds);
  const result = await request.query(`
    SELECT ic.InsuranceCompanyId, ic.CompanyName, ic.HospitalId, h.HospitalName
    FROM dbo.InsuranceCompanies ic JOIN dbo.Hospitals h ON h.HospitalId = ic.HospitalId
    WHERE ic.IsActive = 1 AND (@Scope IS NULL OR ic.HospitalId IN (SELECT value FROM OPENJSON(@Scope)))
    ORDER BY h.HospitalName, ic.CompanyName;`);
  return result.recordset.map((r) => ({ id: r.InsuranceCompanyId, name: r.CompanyName, hospitalId: r.HospitalId, hospitalName: r.HospitalName }));
}

const INSURANCE_JSON_COLUMNS = `
  CompanyId INT '$.insuranceCompanyId', Level NVARCHAR(10) '$.level', PolicyNumber NVARCHAR(50) '$.policyNumber',
  GroupNumber NVARCHAR(50) '$.groupNumber', PlanName NVARCHAR(100) '$.planName',
  Relationship NVARCHAR(20) '$.subscriberRelationship',
  SubscriberPrefix NVARCHAR(20) '$.subscriberPrefix', SubscriberFirstName NVARCHAR(100) '$.subscriberFirstName', SubscriberMiddleName NVARCHAR(100) '$.subscriberMiddleName', SubscriberLastName NVARCHAR(100) '$.subscriberLastName', SubscriberSuffix NVARCHAR(20) '$.subscriberSuffix', SubscriberAddressLine1 NVARCHAR(200) '$.subscriberAddressLine1', SubscriberCity NVARCHAR(100) '$.subscriberCity', SubscriberStateProvince NVARCHAR(100) '$.subscriberStateProvince', SubscriberPostalCode NVARCHAR(20) '$.subscriberPostalCode', SubscriberCountry NVARCHAR(100) '$.subscriberCountry',
  SubscriberBirthDate DATE '$.subscriberBirthDate', EffectiveDate DATE '$.effectiveDate', ExpirationDate DATE '$.expirationDate',
  IsActive BIT '$.isActive', Notes NVARCHAR(500) '$.notes'`;

const INSERT_INSURANCES = `
  INSERT INTO dbo.PatientInsurances (InternalPatientId, InsuranceCompanyId, InsuranceLevel, PolicyNumber, GroupNumber, PlanName,
         SubscriberRelationship, SubscriberPrefix, SubscriberFirstName, SubscriberMiddleName, SubscriberLastName, SubscriberSuffix, SubscriberAddressLine1, SubscriberCity, SubscriberStateProvince, SubscriberPostalCode, SubscriberCountry, SubscriberBirthDate, EffectiveDate, ExpirationDate, IsActive, Notes, LASTUPDATEUSERID)
  SELECT @Id, j.CompanyId, j.Level, j.PolicyNumber, j.GroupNumber, j.PlanName, j.Relationship,
         j.SubscriberPrefix, j.SubscriberFirstName, j.SubscriberMiddleName, j.SubscriberLastName, j.SubscriberSuffix, j.SubscriberAddressLine1, j.SubscriberCity, j.SubscriberStateProvince, j.SubscriberPostalCode, j.SubscriberCountry, j.SubscriberBirthDate, j.EffectiveDate, j.ExpirationDate, j.IsActive, j.Notes, @ActorId
  FROM OPENJSON(@NewPolicies) WITH (${INSURANCE_JSON_COLUMNS}) j;`;

function bind(request, values) {
  return Object.keys(values).map((key) => {
    const col = PATIENT_COLUMNS[key];
    if (!col) throw new Error(`Unknown patient field: ${key}`);
    request.input(`f_${key}`, col.type, col.isDate ? toSqlDate(values[key]) : values[key]);
    return key;
  });
}

/**
 * Registers a patient at a hospital. The PatientId is filled in by the database trigger (issuer + internal id)
 * and the ADT^A04 event written; LASTUPDATEUSERID is the registering user.
 */
async function createPatient(values, issuer, hospitalId, actorId, insurances = []) {
  const pool = await getPool();
  const request = pool.request().input('Issuer', sql.NVarChar(64), issuer).input('HospitalId', sql.Int, hospitalId).input('ActorId', sql.Int, actorId);
  request.input('NewPolicies', sql.NVarChar(sql.MAX), insurances.length ? JSON.stringify(insurances) : null);
  const keys = bind(request, values);
  const result = await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;
    DECLARE @New TABLE (Id BIGINT);
    INSERT INTO dbo.Patients (IssuerOfPatientId, LASTUPDATEUSERID, ${keys.map((k) => PATIENT_COLUMNS[k].column).join(', ')})
    OUTPUT inserted.InternalPatientId INTO @New (Id)
    VALUES (@Issuer, @ActorId, ${keys.map((k) => `@f_${k}`).join(', ')});
    DECLARE @Id BIGINT = (SELECT Id FROM @New);
    INSERT INTO dbo.PatientHospitals (InternalPatientId, HospitalId, LinkedBy)
    SELECT @Id, @HospitalId, @ActorId
    WHERE NOT EXISTS (SELECT 1 FROM dbo.PatientHospitals WHERE InternalPatientId = @Id AND HospitalId = @HospitalId);
    IF @NewPolicies IS NOT NULL BEGIN ${INSERT_INSURANCES} END
    COMMIT;
    SELECT @Id AS Id;`);
  return Number(result.recordset[0].Id);
}

const STALE = 51001;
const RULE_NUMBERS = [51002, 51003];
/** Maps the stale (51001) and insurance-rule (51002, 51003) errors the SQL below raises. */
const dbReason = (err) => {
  const n = err?.number ?? err?.originalError?.info?.number;
  if (n === STALE) return { stale: true };
  if (RULE_NUMBERS.includes(n)) return { rule: err.originalError?.info?.message || err.message };
  return null;
};

/**
 * One transaction: the patient fields (if any), then policy changes, then new policies. `fieldChanges` may be empty.
 * Returns { stale: true }, { rule: message } or { ok: true }. The patient version is only checked when fields change;
 * each changed policy is checked against its own version. The triggers write one ADT^A08 for the transaction.
 */
async function updatePatient(internalPatientId, fieldChanges, version, actorId, insurances = {}) {
  const policyUpdates = insurances.updates || [];
  const policyInserts = insurances.inserts || [];
  const pool = await getPool();
  const request = pool
    .request()
    .input('Id', sql.BigInt, internalPatientId)
    .input('Version', sql.Binary(8), fromVersion(version))
    .input('ActorId', sql.Int, actorId)
    .input('PolicyUpdates', sql.NVarChar(sql.MAX), policyUpdates.length ? JSON.stringify(policyUpdates) : null)
    .input('ExpectedUpdates', sql.Int, policyUpdates.length)
    .input('NewPolicies', sql.NVarChar(sql.MAX), policyInserts.length ? JSON.stringify(policyInserts) : null);
  const keys = bind(request, fieldChanges);
  const sets = [...keys.map((k) => `${PATIENT_COLUMNS[k].column} = @f_${k}`), 'UpdatedAt = SYSDATETIMEOFFSET()', 'LASTUPDATEUSERID = @ActorId'];
  const patientSql = keys.length
    ? `UPDATE dbo.Patients SET ${sets.join(', ')} WHERE InternalPatientId = @Id AND RowVer = @Version;
       IF @@ROWCOUNT = 0 THROW 51001, 'Stale patient.', 1;`
    : '';
  try {
    await request.query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      ${patientSql}
      IF @PolicyUpdates IS NOT NULL
      BEGIN
        UPDATE pi SET InsuranceCompanyId = j.CompanyId, InsuranceLevel = j.Level, PolicyNumber = j.PolicyNumber,
               GroupNumber = j.GroupNumber, PlanName = j.PlanName, SubscriberRelationship = j.Relationship,
               SubscriberPrefix = j.SubscriberPrefix, SubscriberFirstName = j.SubscriberFirstName, SubscriberMiddleName = j.SubscriberMiddleName, SubscriberLastName = j.SubscriberLastName, SubscriberSuffix = j.SubscriberSuffix, SubscriberAddressLine1 = j.SubscriberAddressLine1, SubscriberCity = j.SubscriberCity, SubscriberStateProvince = j.SubscriberStateProvince, SubscriberPostalCode = j.SubscriberPostalCode, SubscriberCountry = j.SubscriberCountry,
               SubscriberBirthDate = j.SubscriberBirthDate, EffectiveDate = j.EffectiveDate,
               ExpirationDate = j.ExpirationDate, IsActive = j.IsActive, Notes = j.Notes,
               UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @ActorId
        FROM dbo.PatientInsurances pi
        JOIN OPENJSON(@PolicyUpdates) WITH (Id BIGINT '$.id', Version VARCHAR(16) '$.version', ${INSURANCE_JSON_COLUMNS}) j
          ON j.Id = pi.InternalPatientInsuranceId AND pi.InternalPatientId = @Id AND pi.RowVer = CONVERT(BINARY(8), CONCAT('0x', j.Version), 1);
        IF @@ROWCOUNT <> @ExpectedUpdates THROW 51001, 'Stale policy.', 1;
      END
      IF @NewPolicies IS NOT NULL BEGIN ${INSERT_INSURANCES} END
      COMMIT;`);
    return { ok: true };
  } catch (err) {
    const reason = dbReason(err);
    if (!reason) throw err;
    return reason;
  }
}

/** Records that a patient visited another hospital, so its staff can see them. */
async function linkHospital(internalPatientId, hospitalId, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('Id', sql.BigInt, internalPatientId)
    .input('HospitalId', sql.Int, hospitalId)
    .input('ActorId', sql.Int, actorId)
    .query(`
      INSERT INTO dbo.PatientHospitals (InternalPatientId, HospitalId, LinkedBy)
      SELECT @Id, @HospitalId, @ActorId
      WHERE NOT EXISTS (SELECT 1 FROM dbo.PatientHospitals WHERE InternalPatientId = @Id AND HospitalId = @HospitalId);`);
}

/** Runs dbo.usp_Patients_Delete. Returns { result, paths } — the document files the caller should remove. */
async function deletePatient(internalPatientId, version, actorId) {
  const pool = await getPool();
  const { recordsets } = await pool
    .request()
    .input('InternalPatientId', sql.BigInt, internalPatientId)
    .input('Version', sql.Binary(8), fromVersion(version))
    .input('ActorId', sql.Int, actorId)
    .execute('dbo.usp_Patients_Delete');
  return { result: recordsets[0][0].Result, paths: (recordsets[1] || []).map((r) => r.DocumentPath) };
}

/* ---------- Documents ---------- */

const mapDocument = (d) => ({
  id: Number(d.InternalDocumentId),
  patientId: Number(d.InternalPatientId),
  title: d.DocumentTitle,
  type: d.DocumentType,
  fileName: d.OriginalFileName,
  mimeType: d.MimeType,
  sizeBytes: Number(d.FileSizeBytes),
  hospitalId: d.HospitalId,
  hospitalName: d.HospitalName,
  uploadedBy: d.UploadedByName,
  uploadedAt: d.UploadedAt,
  path: d.DocumentPath,
});

async function listDocuments(internalPatientId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, internalPatientId)
    .query(`
      SELECT d.*, h.HospitalName, u.DisplayName AS UploadedByName
      FROM dbo.PatientDocuments d
      LEFT JOIN dbo.Hospitals h ON h.HospitalId = d.HospitalId
      LEFT JOIN dbo.Users u ON u.UserId = d.UploadedBy
      WHERE d.InternalPatientId = @Id
      ORDER BY d.UploadedAt DESC, d.InternalDocumentId DESC;`);
  return result.recordset.map(mapDocument);
}

async function getDocument(internalDocumentId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, internalDocumentId)
    .query(`
      SELECT d.*, h.HospitalName, u.DisplayName AS UploadedByName
      FROM dbo.PatientDocuments d
      LEFT JOIN dbo.Hospitals h ON h.HospitalId = d.HospitalId
      LEFT JOIN dbo.Users u ON u.UserId = d.UploadedBy
      WHERE d.InternalDocumentId = @Id;`);
  return result.recordset[0] ? mapDocument(result.recordset[0]) : null;
}

async function addDocument(doc) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('PatientId', sql.BigInt, doc.patientId)
    .input('Path', sql.NVarChar(400), doc.path)
    .input('Title', sql.NVarChar(200), doc.title)
    .input('Type', sql.NVarChar(50), doc.type)
    .input('FileName', sql.NVarChar(255), doc.fileName)
    .input('Mime', sql.VarChar(100), doc.mimeType)
    .input('Size', sql.BigInt, doc.sizeBytes)
    .input('HospitalId', sql.Int, doc.hospitalId)
    .input('UploadedBy', sql.Int, doc.uploadedBy)
    .query(`
      INSERT INTO dbo.PatientDocuments (InternalPatientId, DocumentPath, DocumentTitle, DocumentType, OriginalFileName, MimeType, FileSizeBytes, HospitalId, UploadedBy)
      OUTPUT inserted.InternalDocumentId
      VALUES (@PatientId, @Path, @Title, @Type, @FileName, @Mime, @Size, @HospitalId, @UploadedBy);`);
  return Number(result.recordset[0].InternalDocumentId);
}

async function deleteDocument(internalDocumentId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, internalDocumentId)
    .query('DELETE FROM dbo.PatientDocuments OUTPUT deleted.DocumentPath WHERE InternalDocumentId = @Id;');
  return result.recordset[0]?.DocumentPath ?? null;
}

/* ---------- Audit log (dbo.PatientAuditLog) ---------- */

/**
 * Writes one app-recorded event (views and document access; data changes are written by triggers).
 * With `dedupeMinutes`, nothing is written when the same user logged the same event for the patient that recently.
 */
async function addAuditEvent({ patientId, type, userId, hospitalId = null, detail = null, dedupeMinutes = 0 }) {
  const pool = await getPool();
  await pool
    .request()
    .input('Id', sql.BigInt, patientId)
    .input('Type', sql.VarChar(20), type)
    .input('UserId', sql.Int, userId)
    .input('HospitalId', sql.Int, hospitalId)
    .input('Detail', sql.NVarChar(400), detail ? detail.slice(0, 400) : null)
    .input('Dedupe', sql.Int, dedupeMinutes)
    .query(`
      INSERT INTO dbo.PatientAuditLog (InternalPatientId, PatientId, EventType, HospitalId, HospitalName, UserId, UserDisplayName, UserName, Detail)
      SELECT p.InternalPatientId, p.PatientId, @Type, h.HospitalId, h.HospitalName, @UserId, u.DisplayName, u.Username, @Detail
      FROM dbo.Patients p
      LEFT JOIN dbo.Hospitals h ON h.HospitalId = @HospitalId
      LEFT JOIN dbo.Users u ON u.UserId = @UserId
      WHERE p.InternalPatientId = @Id
        AND (@Dedupe = 0 OR NOT EXISTS (
              SELECT 1 FROM dbo.PatientAuditLog a
              WHERE a.InternalPatientId = @Id AND a.EventType = @Type AND a.UserId = @UserId
                AND a.EventAt >= DATEADD(MINUTE, -@Dedupe, SYSDATETIMEOFFSET())));`);
}

/**
 * Who an audit row names: the display name when it has a user id, otherwise the recorded user name as it is
 * (a change made with only LASTUPDATEUSER set, e.g. by an interface).
 */
function auditActorName(a) {
  if (a.UserId !== null && a.UserId !== undefined) return a.UserDisplayName || a.UserName || null;
  return a.UserName || a.UserDisplayName || null;
}

/** The patient's audit trail, oldest first. */
async function listAuditEvents(internalPatientId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Id', sql.BigInt, internalPatientId)
    .query(`
      SELECT AuditId, ChangeSetId, EventType, FieldName, OldValue, NewValue, HospitalId, HospitalName,
             UserId, UserDisplayName, UserName, Detail, EventAt
      FROM dbo.PatientAuditLog
      WHERE InternalPatientId = @Id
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

module.exports = {
  auditActorName,
  PATIENT_COLUMNS,
  patientStats,
  searchPatients,
  getPatient,
  getInsurers,
  listInsurers,
  createPatient,
  updatePatient,
  linkHospital,
  deletePatient,
  listDocuments,
  getDocument,
  addDocument,
  deleteDocument,
  addAuditEvent,
  listAuditEvents,
};

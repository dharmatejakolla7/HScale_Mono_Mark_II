'use strict';

const path = require('path');
const config = require('../config');
const patients = require('../repositories/patient.repository');
const directory = require('../repositories/directory.repository');
const access = require('./access');
const fileStore = require('./file-store');
const { P } = require('./privilege.service');
const { HttpError, ValidationError } = require('../utils/http-errors');
const logger = require('../utils/logger');

const SEXES = ['Female', 'Male', 'Other', 'Unknown'];
const MARITAL_STATUSES = ['Single', 'Married', 'Divorced', 'Widowed', 'Separated', 'Unknown'];
const DOCUMENT_TYPES = ['Referral', 'Lab report', 'Imaging report', 'Prescription', 'Consent form', 'Insurance card', 'ID document', 'Discharge summary', 'Clinical note', 'Other'];

const PERSON_NAME = /^[\p{L}\p{M}' .-]+$/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ().-]{3,30}$/;
const VERSION = /^[0-9a-f]{16}$/i;
const NAME_MESSAGE = 'Use letters, spaces, apostrophes, dots or hyphens.';
const PHONE_MESSAGE = 'Use digits, spaces and + ( ) - . only.';

const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const forbidden = (m) => new HttpError(403, 'FORBIDDEN', m);
const notFound = () => new HttpError(404, 'NOT_FOUND', 'Patient not found.');
const staleError = () =>
  new HttpError(409, 'STALE', 'Someone else changed this patient after you opened the record. Close it and open it again to see the latest details.');

function localToday() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Field validator: one message per field, whitespace normalised, blank -> null. */
function reader(src) {
  const errors = {};
  const values = {};
  const fail = (k, m) => {
    if (!errors[k]) errors[k] = m;
  };
  return {
    values,
    fail,
    text(key, label, { required = false, max, pattern, patternMessage, lower = false, multiline = false } = {}) {
      const raw = src[key];
      if (raw !== undefined && raw !== null && typeof raw !== 'string') return fail(key, `${label} is invalid.`);
      let v = (raw ?? '').trim();
      if (!multiline) v = v.replace(/\s+/g, ' ');
      if (lower) v = v.toLowerCase();
      if (!v) {
        if (required) fail(key, `${label} is required.`);
        values[key] = null;
        return;
      }
      if (max && v.length > max) fail(key, `${label} must be ${max} characters or fewer.`);
      else if (pattern && !pattern.test(v)) fail(key, patternMessage || `${label} is invalid.`);
      values[key] = v;
    },
    choice(key, label, options) {
      this.text(key, label, { max: 40 });
      if (values[key] && !options.includes(values[key])) fail(key, `Choose a valid ${label.toLowerCase()}.`);
    },
    date(key, label) {
      this.text(key, label, { max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/, patternMessage: `${label} must be a valid date.` });
      const v = values[key];
      if (!v || errors[key]) return;
      const [y, m, d] = v.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) fail(key, `${label} must be a valid date.`);
      else if (v < '1900-01-01' || v > localToday()) fail(key, `${label} must be between 1900 and today.`);
    },
    // A calendar date that may lie in the future (policy start / end).
    anyDate(key, label) {
      this.text(key, label, { max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/, patternMessage: `${label} must be a valid date.` });
      const v = values[key];
      if (!v || errors[key]) return;
      const [y, m, d] = v.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d || y < 1900 || y > 2200) {
        fail(key, `${label} must be a valid date.`);
      }
    },
    bool(key, label, fallback) {
      const raw = src[key];
      if (raw === undefined || raw === null) values[key] = fallback;
      else if (typeof raw !== 'boolean') fail(key, `${label} is invalid.`);
      else values[key] = raw;
    },
    done() {
      if (Object.keys(errors).length) throw new ValidationError(errors);
      return values;
    },
  };
}

const phone = (key, label) => (f) => f.text(key, label, { max: 30, pattern: PHONE, patternMessage: PHONE_MESSAGE });
const email = (key, label) => (f) => f.text(key, label, { max: 256, lower: true, pattern: EMAIL, patternMessage: 'Enter a valid email address.' });
const plain = (key, label, max) => (f) => f.text(key, label, { max });
const personName = (key, label, max, required = false) => (f) => f.text(key, label, { required, max, pattern: PERSON_NAME, patternMessage: NAME_MESSAGE });

/** One rule per field in PATIENT_COLUMNS. */
const PATIENT_RULES = {
  prefix: personName('prefix', 'Prefix', 20),
  firstName: personName('firstName', 'First name', 100, true),
  middleName: personName('middleName', 'Middle name', 100),
  lastName: personName('lastName', 'Last name', 100, true),
  suffix: personName('suffix', 'Suffix', 20),
  dateOfBirth: (f) => f.date('dateOfBirth', 'Date of birth'),
  sex: (f) => f.choice('sex', 'Sex', SEXES),
  maritalStatus: (f) => f.choice('maritalStatus', 'Marital status', MARITAL_STATUSES),
  race: plain('race', 'Race', 60),
  ethnicity: plain('ethnicity', 'Ethnicity', 60),
  preferredLanguage: plain('preferredLanguage', 'Preferred language', 40),
  interpreterRequired: (f) => f.bool('interpreterRequired', 'Interpreter required', false),
  homePhone: phone('homePhone', 'Home phone'),
  mobilePhone: phone('mobilePhone', 'Mobile phone'),
  workPhone: phone('workPhone', 'Work phone'),
  email: email('email', 'Email'),
  addressLine1: plain('addressLine1', 'Address line 1', 200),
  addressLine2: plain('addressLine2', 'Address line 2', 200),
  city: plain('city', 'City', 100),
  stateProvince: plain('stateProvince', 'State / Province', 100),
  postalCode: plain('postalCode', 'Postal code', 20),
  country: plain('country', 'Country', 100),
  guarantorPrefix: personName('guarantorPrefix', 'Guarantor prefix', 20),
  guarantorFirstName: personName('guarantorFirstName', 'Guarantor first name', 100),
  guarantorMiddleName: personName('guarantorMiddleName', 'Guarantor middle name', 100),
  guarantorLastName: personName('guarantorLastName', 'Guarantor last name', 100),
  guarantorSuffix: personName('guarantorSuffix', 'Guarantor suffix', 20),
  guarantorRelationship: plain('guarantorRelationship', 'Relationship to patient', 50),
  guarantorPhone: phone('guarantorPhone', 'Guarantor phone'),
  guarantorEmail: email('guarantorEmail', 'Guarantor email'),
  guarantorAddressLine1: plain('guarantorAddressLine1', 'Guarantor address', 200),
  guarantorCity: plain('guarantorCity', 'Guarantor city', 100),
  guarantorStateProvince: plain('guarantorStateProvince', 'Guarantor state / province', 100),
  guarantorPostalCode: plain('guarantorPostalCode', 'Guarantor postal code', 20),
  guarantorCountry: plain('guarantorCountry', 'Guarantor country', 100),
  emergencyContactPrefix: personName('emergencyContactPrefix', 'Emergency contact prefix', 20),
  emergencyContactFirstName: personName('emergencyContactFirstName', 'Emergency contact first name', 100),
  emergencyContactMiddleName: personName('emergencyContactMiddleName', 'Emergency contact middle name', 100),
  emergencyContactLastName: personName('emergencyContactLastName', 'Emergency contact last name', 100),
  emergencyContactSuffix: personName('emergencyContactSuffix', 'Emergency contact suffix', 20),
  emergencyContactRelationship: plain('emergencyContactRelationship', 'Relationship', 50),
  emergencyContactPhone: phone('emergencyContactPhone', 'Emergency contact phone'),
  emergencyContactEmail: email('emergencyContactEmail', 'Emergency contact email'),
  emergencyContactAddressLine1: plain('emergencyContactAddressLine1', 'Emergency contact address', 200),
  emergencyContactCity: plain('emergencyContactCity', 'Emergency contact city', 100),
  emergencyContactStateProvince: plain('emergencyContactStateProvince', 'Emergency contact state / province', 100),
  emergencyContactPostalCode: plain('emergencyContactPostalCode', 'Emergency contact postal code', 20),
  emergencyContactCountry: plain('emergencyContactCountry', 'Emergency contact country', 100),
  patientNotes: (f) => f.text('patientNotes', 'Patient notes', { max: 4000, multiline: true }),
};

function applyRules(f, src, partial) {
  for (const [key, rule] of Object.entries(PATIENT_RULES)) {
    if (!partial || Object.prototype.hasOwnProperty.call(src, key)) rule(f);
  }
}

function diff(values, current) {
  const changed = {};
  for (const [k, v] of Object.entries(values)) if (v !== (current[k] ?? null)) changed[k] = v;
  return changed;
}

/* ---------- Insurance policies ---------- */

const INSURANCE_LEVELS = ['Primary', 'Secondary', 'Tertiary', 'Other'];
const ONE_ACTIVE_LEVELS = ['Primary', 'Secondary', 'Tertiary'];
const SUBSCRIBER_RELATIONSHIPS = ['Self', 'Spouse', 'Child', 'Parent', 'Other'];
const POLICY_FIELDS = [
  'insuranceCompanyId', 'level', 'policyNumber', 'groupNumber', 'planName', 'subscriberRelationship',
  'subscriberPrefix', 'subscriberFirstName', 'subscriberMiddleName', 'subscriberLastName', 'subscriberSuffix', 'subscriberAddressLine1', 'subscriberCity', 'subscriberStateProvince', 'subscriberPostalCode', 'subscriberCountry', 'subscriberBirthDate', 'effectiveDate', 'expirationDate', 'isActive', 'notes',
];

const insuranceError = (index, message) => new ValidationError({ insurances: `Insurance ${index + 1}: ${message}` });

/** Reads one policy from the request. Throws a ValidationError naming the policy and the first problem. */
function readPolicy(raw, index) {
  const item = asObject(raw);
  const f = reader(item);
  f.text('level', 'Level', { required: true, max: 10 });
  if (f.values.level && !INSURANCE_LEVELS.includes(f.values.level)) f.fail('level', 'Choose a valid level.');
  f.text('policyNumber', 'Policy number', { required: true, max: 50 });
  f.text('groupNumber', 'Group number', { max: 50 });
  f.text('planName', 'Plan name', { max: 100 });
  f.text('subscriberRelationship', 'Subscriber relationship', { max: 20 });
  if (!f.values.subscriberRelationship) f.values.subscriberRelationship = 'Self';
  else if (!SUBSCRIBER_RELATIONSHIPS.includes(f.values.subscriberRelationship)) f.fail('subscriberRelationship', 'Choose a valid subscriber relationship.');
  f.text('subscriberPrefix', 'Subscriber prefix', { max: 20 });
  f.text('subscriberFirstName', 'Subscriber first name', { max: 100 });
  f.text('subscriberMiddleName', 'Subscriber middle name', { max: 100 });
  f.text('subscriberLastName', 'Subscriber last name', { max: 100 });
  f.text('subscriberSuffix', 'Subscriber suffix', { max: 20 });
  f.text('subscriberAddressLine1', 'Subscriber address', { max: 200 });
  f.text('subscriberCity', 'Subscriber city', { max: 100 });
  f.text('subscriberStateProvince', 'Subscriber state / province', { max: 100 });
  f.text('subscriberPostalCode', 'Subscriber postal code', { max: 20 });
  f.text('subscriberCountry', 'Subscriber country', { max: 100 });
  f.date('subscriberBirthDate', 'Subscriber date of birth');
  f.anyDate('effectiveDate', 'Effective date');
  f.anyDate('expirationDate', 'Expiration date');
  f.bool('isActive', 'Active', true);
  f.text('notes', 'Notes', { max: 500, multiline: true });
  const companyId = Number(item.insuranceCompanyId);
  if (!Number.isInteger(companyId) || companyId <= 0) f.fail('insuranceCompanyId', 'Insurance company is required.');
  else f.values.insuranceCompanyId = companyId;

  try {
    f.done();
  } catch (err) {
    throw insuranceError(index, Object.values(err.fields)[0]);
  }
  const v = f.values;
  if (v.effectiveDate && v.expirationDate && v.expirationDate < v.effectiveDate) {
    throw insuranceError(index, 'Expiration date cannot be before the effective date.');
  }
  const id = item.id === undefined || item.id === null ? null : Number(item.id);
  if (id !== null && !Number.isInteger(id)) throw insuranceError(index, 'The policy reference is invalid.');
  const version = typeof item.version === 'string' && VERSION.test(item.version) ? item.version.toLowerCase() : null;
  return { id, version, ...v };
}

const readPolicies = (list) => {
  if (!Array.isArray(list)) throw new ValidationError({ insurances: 'Insurance details are invalid.' });
  if (list.length > 20) throw new ValidationError({ insurances: 'Record at most 20 insurance policies.' });
  return list.map(readPolicy);
};

/** At most one active policy at each of Primary, Secondary and Tertiary. `policies` is the final set. */
function checkLevels(policies) {
  const seen = new Set();
  for (const p of policies) {
    if (!p.isActive || !ONE_ACTIVE_LEVELS.includes(p.level)) continue;
    if (seen.has(p.level)) throw ruleError(`A patient can have only one active ${p.level.toLowerCase()} insurance. Make the other one inactive first.`);
    seen.add(p.level);
  }
}

/** A new or re-pointed policy needs an active company at one of `hospitalIds`. */
async function checkCompanies(policies, keepCompanyOf, hospitalIds) {
  const wanted = policies.filter((p) => !keepCompanyOf(p));
  const companies = new Map((await patients.getInsurers([...new Set(wanted.map((p) => p.insuranceCompanyId))])).map((c) => [c.id, c]));
  policies.forEach((p, index) => {
    if (keepCompanyOf(p)) return;
    const company = companies.get(p.insuranceCompanyId);
    if (!company) throw insuranceError(index, 'Choose an insurance company from the list.');
    if (!hospitalIds.includes(company.hospitalId)) throw insuranceError(index, `${company.name} belongs to a hospital this patient is not registered at.`);
    if (!company.isActive) throw insuranceError(index, `${company.name} is marked inactive.`);
  });
}

const toPolicyRow = ({ id, version, ...rest }) => ({ id, version, ...rest });
const policyDiffers = (a, b) => POLICY_FIELDS.some((k) => (a[k] ?? null) !== (b[k] ?? null));

/** Splits the submitted policies into updates (changed existing), inserts (no id) and the final set. */
async function planInsuranceChanges(submitted, current, editHospitalIds) {
  const policies = readPolicies(submitted);
  const byId = new Map(current.insurances.map((p) => [p.id, p]));
  const updates = [];
  const inserts = [];
  const final = new Map(current.insurances.map((p) => [p.id, p]));
  policies.forEach((p, index) => {
    if (p.id === null) {
      inserts.push(p);
      return;
    }
    const existing = byId.get(p.id);
    if (!existing) throw insuranceError(index, 'This policy no longer exists. Close the record and open it again.');
    if (!policyDiffers(p, existing)) return;
    if (p.version !== existing.version) throw staleError();
    updates.push(p);
    final.set(p.id, p);
  });
  const setForRules = [...final.values(), ...inserts];
  checkLevels(setForRules);
  const changed = [...updates, ...inserts];
  await checkCompanies(
    changed,
    (p) => p.id !== null && byId.get(p.id).insuranceCompanyId === p.insuranceCompanyId,
    editHospitalIds,
  );
  return { updates: updates.map(toPolicyRow), inserts: inserts.map(toPolicyRow) };
}

const ruleError = (message) => new ValidationError({ insurances: message });

/* ---------- Access: a patient is visible at the hospitals they are registered at / visited ---------- */

const accessibleHospitals = (actor, code) => (actor.access.systemAdmin ? null : access.hospitalsWith(actor.access, code));

/** Hospitals of this patient where the actor holds `code`. */
function hospitalsFor(actor, patient, code) {
  return patient.hospitals.map((h) => h.hospitalId).filter((id) => access.can(actor.access, code, id));
}

/** Loads a patient the actor may see, or 404 (so nobody learns that a patient exists elsewhere). */
async function loadVisible(actor, id) {
  const patient = await patients.getPatient(id);
  if (!patient || !hospitalsFor(actor, patient, P.PATIENTS_ACCESS).length) throw notFound();
  return patient;
}

function permissionsFor(actor, patient) {
  const has = (code) => hospitalsFor(actor, patient, code).length > 0;
  return {
    edit: has(P.PATIENTS_EDIT),
    // A patient record is shared by every hospital they visit, so deleting it needs the privilege at all of them.
    delete: access.canAtAll(actor.access, P.PATIENTS_DELETE, patient.hospitals.map((h) => h.hospitalId)),
    viewDocuments: has(P.DOCUMENTS_VIEW),
    addDocuments: has(P.DOCUMENTS_ADD),
    deleteDocuments: has(P.DOCUMENTS_DELETE),
    viewAudit: has(P.PATIENTS_AUDIT),
    linkHospitals: accessibleHospitals(actor, P.PATIENTS_EDIT),
  };
}

/** Patients the actor may see, filtered by an optional search term and hospital. */
async function search(actor, query) {
  const q = asObject(query);
  const term = typeof q.q === 'string' ? q.q.trim().slice(0, 100) : '';
  const hospitalId = q.hospital !== undefined ? Number(q.hospital) : null;
  const scope = accessibleHospitals(actor, P.PATIENTS_ACCESS);
  if (hospitalId !== null && (!Number.isInteger(hospitalId) || (scope && !scope.includes(hospitalId)))) {
    throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
  }
  return patients.searchPatients({ term: term || null, hospitalIds: scope, hospitalId });
}

async function getChart(actor, id) {
  const patient = await loadVisible(actor, id);
  const perms = permissionsFor(actor, patient);
  // Show only the hospitals the actor has access to; the rest are counted.
  const visible = patient.hospitals.filter((h) => access.can(actor.access, P.PATIENTS_ACCESS, h.hospitalId));
  await audit(actor, id, 'VIEWED', { dedupeMinutes: VIEW_DEDUPE_MINUTES });
  return {
    ...patient,
    hospitals: visible,
    hiddenHospitalCount: patient.hospitals.length - visible.length,
    permissions: { ...perms, linkHospitals: undefined },
  };
}

/** body: { hospitalId, ...fields } — registers the patient at that hospital, under its issuer. */
async function register(actor, body) {
  const src = asObject(body);
  const hospitalId = Number(src.hospitalId);
  const hospital = (await directory.listHospitals()).find((h) => h.id === hospitalId);
  if (!hospital) throw new ValidationError({ hospitalId: 'Choose the hospital the patient is registering at.' });
  if (!access.can(actor.access, P.PATIENTS_EDIT, hospitalId)) throw forbidden(`You cannot register patients at ${hospital.name}.`);
  if (!hospital.isActive) throw new ValidationError({ hospitalId: `${hospital.name} is marked inactive.` });

  const f = reader(src);
  applyRules(f, src, false);
  const values = f.done();
  const policies = src.insurances === undefined ? [] : readPolicies(src.insurances);
  checkLevels(policies);
  await checkCompanies(policies, () => false, [hospitalId]);
  let id;
  try {
    id = await patients.createPatient(values, hospital.issuerOfPatientId, hospitalId, actor.id, policies.map(toPolicyRow));
  } catch (err) {
    if (err?.number === 51002 || err?.number === 51003) throw ruleError(err.message);
    throw err;
  }
  const created = await patients.getPatient(id);
  return { id, patientId: created.patientId, issuerOfPatientId: created.issuerOfPatientId, name: `${values.firstName} ${values.lastName}` };
}

/** body: { version, changes } — only changed fields; needs "Can edit patients" at one of the patient's hospitals. */
async function update(actor, id, body) {
  const src = asObject(body);
  if (typeof src.version !== 'string' || !VERSION.test(src.version)) {
    throw new HttpError(400, 'BAD_REQUEST', 'The record version is missing. Reload the page and try again.');
  }
  const current = await loadVisible(actor, id);
  if (!permissionsFor(actor, current).edit) throw forbidden('You do not have the "Can edit patients" privilege at this patient\'s hospitals.');

  const changes = asObject(src.changes);
  const f = reader(changes);
  applyRules(f, changes, true);
  const changed = diff(f.done(), current.fields);
  const hasFieldChanges = Object.keys(changed).length > 0;
  // Patient fields are guarded by the patient's version; each changed policy by its own.
  if (hasFieldChanges && current.version !== src.version.toLowerCase()) throw staleError();

  const insurances =
    changes.insurances === undefined
      ? { updates: [], inserts: [] }
      : await planInsuranceChanges(changes.insurances, current, hospitalsFor(actor, current, P.PATIENTS_EDIT));
  const insuranceCount = insurances.updates.length + insurances.inserts.length;
  if (!hasFieldChanges && !insuranceCount) return { unchanged: true, id };

  const outcome = await patients.updatePatient(id, changed, current.version, actor.id, insurances);
  if (outcome.stale) throw staleError();
  if (outcome.rule) throw ruleError(outcome.rule);
  return { id, changedFields: Object.keys(changed), insurancesChanged: insuranceCount };
}

/** Active insurance companies at the hospitals where the actor can edit patients, for the policy pickers. */
async function insurers(actor) {
  return patients.listInsurers(accessibleHospitals(actor, P.PATIENTS_EDIT));
}

/** Records a visit at another hospital the actor works at, so that hospital's staff can see the patient. */
async function linkHospital(actor, id, body) {
  const patient = await loadVisible(actor, id);
  const hospitalId = Number(asObject(body).hospitalId);
  if (!access.can(actor.access, P.PATIENTS_EDIT, hospitalId)) throw forbidden('You cannot register patients at that hospital.');
  if (!(await directory.listHospitals()).some((h) => h.id === hospitalId)) throw new ValidationError({ hospitalId: 'Choose a hospital.' });
  if (patient.hospitals.some((h) => h.hospitalId === hospitalId)) return { unchanged: true };
  await patients.linkHospital(id, hospitalId, actor.id);
  return { linked: true };
}

async function remove(actor, id, query) {
  const version = asObject(query).version;
  if (typeof version !== 'string' || !VERSION.test(version)) {
    throw new HttpError(400, 'BAD_REQUEST', 'The record version is missing. Reload the page and try again.');
  }
  const patient = await loadVisible(actor, id);
  if (!permissionsFor(actor, patient).delete) {
    throw forbidden('You can delete a patient only if you can delete patients at every hospital they are registered at.');
  }
  const { result, paths } = await patients.deletePatient(id, version.toLowerCase(), actor.id);
  if (result === 'NOT_FOUND') throw notFound();
  if (result === 'STALE') throw staleError();
  for (const p of paths) await removeFile(p);
  return { id, patientId: patient.patientId };
}

/* ---------- Documents (files on the server's disk; rows in dbo.PatientDocuments) ---------- */

const removeFile = fileStore.remove;
const detectType = fileStore.detectType;

async function listDocuments(actor, id) {
  const patient = await loadVisible(actor, id);
  if (!permissionsFor(actor, patient).viewDocuments) throw forbidden('You do not have the "Can view documents" privilege for this patient.');
  return (await patients.listDocuments(id)).map(({ path: _path, ...doc }) => doc);
}

/** file: multer memory file. body: { title, type, hospitalId }. */
async function addDocument(actor, id, file, body) {
  const patient = await loadVisible(actor, id);
  const src = asObject(body);
  const hospitalId = Number(src.hospitalId);
  const allowedHere = hospitalsFor(actor, patient, P.DOCUMENTS_ADD);
  if (!allowedHere.length) throw forbidden('You do not have the "Can add documents" privilege for this patient.');

  const errors = {};
  const title = typeof src.title === 'string' ? src.title.trim().replace(/\s+/g, ' ') : '';
  if (!title) errors.title = 'Give the document a title.';
  else if (title.length > 200) errors.title = 'Use 200 characters or fewer.';
  if (!DOCUMENT_TYPES.includes(src.type)) errors.type = 'Choose a document type.';
  if (!allowedHere.includes(hospitalId)) errors.hospitalId = 'Choose the hospital this document belongs to.';
  if (!file) errors.file = 'Choose a file or scan a document.';
  const mime = file ? detectType(file.buffer, file.mimetype) : null;
  if (file && !mime) errors.file = 'Only PDF, JPEG, PNG and TIFF files can be added to the chart.';
  if (Object.keys(errors).length) throw new ValidationError(errors);

  // Files are stored under <documents>/<internal patient id>/ with a random name; the original name is kept in the row.
  const stored = await fileStore.save([id], file.buffer, mime);

  try {
    const docId = await patients.addDocument({
      patientId: id,
      path: stored,
      title,
      type: src.type,
      fileName: path.basename(String(file.originalname || '')).slice(0, 255) || null,
      mimeType: mime,
      sizeBytes: file.size,
      hospitalId,
      uploadedBy: actor.id,
    });
    await audit(actor, id, 'DOCUMENT_ADDED', { hospitalId, detail: `Document added: ${title} (${src.type})` });
    return { id: docId, title };
  } catch (err) {
    await removeFile(stored);
    throw err;
  }
}

async function getDocumentFile(actor, patientId, documentId) {
  const doc = await patients.getDocument(documentId);
  if (!doc || doc.patientId !== patientId) throw new HttpError(404, 'NOT_FOUND', 'Document not found.');
  const patient = await loadVisible(actor, patientId);
  if (!permissionsFor(actor, patient).viewDocuments) throw forbidden('You do not have the "Can view documents" privilege for this patient.');
  const full = await fileStore.readable(doc.path);
  if (!full) throw new HttpError(410, 'FILE_MISSING', 'The file for this document is no longer on the server.');
  await audit(actor, patientId, 'DOCUMENT_VIEWED', { hospitalId: doc.hospitalId, detail: `Document opened: ${doc.title} (${doc.type})` });
  return { doc, full };
}

async function deleteDocument(actor, patientId, documentId) {
  const doc = await patients.getDocument(documentId);
  if (!doc || doc.patientId !== patientId) throw new HttpError(404, 'NOT_FOUND', 'Document not found.');
  const patient = await loadVisible(actor, patientId);
  if (!permissionsFor(actor, patient).deleteDocuments) throw forbidden('You do not have the "Can delete documents" privilege for this patient.');
  const stored = await patients.deleteDocument(documentId);
  if (stored) await audit(actor, patientId, 'DOCUMENT_DELETED', { hospitalId: doc.hospitalId, detail: `Document deleted: ${doc.title} (${doc.type})` });
  if (stored) await removeFile(stored);
  return { id: documentId, title: doc.title };
}

/* ---------- Audit log ---------- */

// Repeat opens by the same user within this window count as one visit (the chart reloads after every save).
const VIEW_DEDUPE_MINUTES = 5;

const COLUMN_TO_FIELD = Object.fromEntries(Object.entries(patients.PATIENT_COLUMNS).map(([key, c]) => [c.column, key]));
const FIELD_LABELS = {
  dateOfBirth: 'Date of birth',
  stateProvince: 'State / Province',
  guarantorRelationship: 'Guarantor relationship',
  guarantorAddressLine1: 'Guarantor address',
  guarantorStateProvince: 'Guarantor state / province',
  emergencyContactRelationship: 'Emergency contact relationship',
  emergencyContactAddressLine1: 'Emergency contact address',
  emergencyContactStateProvince: 'Emergency contact state / province',
};
const OTHER_COLUMN_LABELS = { PatientId: 'Patient ID', IssuerOfPatientId: 'Issuer of patient ID' };

function fieldLabel(column) {
  if (OTHER_COLUMN_LABELS[column]) return OTHER_COLUMN_LABELS[column];
  const key = COLUMN_TO_FIELD[column];
  if (!key) return column;
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const words = key.replace(/([A-Z0-9]+)/g, ' $1').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function displayValue(column, value) {
  if (value === null || value === undefined) return null;
  if (column === patients.PATIENT_COLUMNS.interpreterRequired.column) return value === 'true' || value === '1' ? 'Yes' : 'No';
  return value;
}

/** Writes an app-recorded audit event. A failure is logged but never fails the request it describes. */
async function audit(actor, patientId, type, extra = {}) {
  try {
    await patients.addAuditEvent({ patientId, type, userId: actor.id, ...extra });
  } catch (err) {
    logger.error(`Could not write ${type} audit event for patient ${patientId}`, err);
  }
}

/**
 * The patient's audit trail, oldest first. Rows written together (one registration or one update) come back as one
 * entry carrying its field changes. Needs "Can view patient audit log" at one of the patient's hospitals.
 */
async function getAudit(actor, id) {
  const patient = await loadVisible(actor, id);
  if (!permissionsFor(actor, patient).viewAudit) {
    throw forbidden('You do not have the "Can view patient audit log" privilege at this patient\'s hospitals.');
  }
  await audit(actor, id, 'AUDIT_VIEWED', { dedupeMinutes: VIEW_DEDUPE_MINUTES });

  // As in the chart, hospitals the actor has no access to are not named.
  const hospitalName = (e) =>
    e.hospitalId === null || access.can(actor.access, P.PATIENTS_ACCESS, e.hospitalId) ? e.hospitalName : 'Another hospital';
  const entries = [];
  const byChangeSet = new Map();
  for (const e of await patients.listAuditEvents(id)) {
    let entry = byChangeSet.get(e.changeSetId);
    if (!entry) {
      entry = { id: e.id, type: e.type, at: e.at, userName: e.userName, userId: e.userId, hospitalName: null, detail: null, changes: [] };
      byChangeSet.set(e.changeSetId, entry);
      entries.push(entry);
    }
    if (e.column) entry.changes.push({ field: fieldLabel(e.column), from: displayValue(e.column, e.oldValue), to: displayValue(e.column, e.newValue) });
    entry.detail ||= e.detail;
    entry.hospitalName ||= e.hospitalName ? hospitalName(e) : null;
  }
  const f = patient.fields;
  return { patientId: patient.patientId, name: [f.firstName, f.lastName].join(' '), entries };
}

/** Active hospitals where the actor holds `code`, for the register form and the list filter. */
async function hospitalsWithPrivilege(actor, code) {
  const scope = accessibleHospitals(actor, code);
  return (await directory.listHospitals(scope))
    .filter((h) => h.isActive)
    .map((h) => ({ id: h.id, name: h.name, issuerOfPatientId: h.issuerOfPatientId }));
}

function lookups() {
  return { sexes: SEXES, maritalStatuses: MARITAL_STATUSES, documentTypes: DOCUMENT_TYPES, maxFileMb: config.documents.maxFileMb };
}

/** Dashboard counts over the patients the actor can see, plus the most recently updated few. */
async function dashboard(actor) {
  const scope = accessibleHospitals(actor, P.PATIENTS_ACCESS);
  const [stats, recent] = await Promise.all([patients.patientStats(scope), patients.searchPatients({ hospitalIds: scope, limit: 500 })]);
  const latest = recent
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, 5)
    .map((p) => ({ id: p.id, patientId: p.patientId, firstName: p.firstName, lastName: p.lastName, dateOfBirth: p.dateOfBirth, sex: p.sex, updatedAt: p.updatedAt }));
  return { ...stats, recent: latest, canRegister: (await hospitalsWithPrivilege(actor, P.PATIENTS_EDIT)).length > 0 };
}

module.exports = {
  dashboard,
  search,
  getChart,
  register,
  update,
  insurers,
  linkHospital,
  remove,
  listDocuments,
  addDocument,
  getDocumentFile,
  deleteDocument,
  getAudit,
  lookups,
  hospitalsFor: hospitalsWithPrivilege,
};

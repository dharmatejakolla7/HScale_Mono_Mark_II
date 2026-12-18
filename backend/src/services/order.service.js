'use strict';

const orders = require('../repositories/order.repository');
const patients = require('../repositories/patient.repository');
const directory = require('../repositories/directory.repository');
const access = require('./access');
const path = require('path');
const config = require('../config');
const fileStore = require('./file-store');
const logger = require('../utils/logger');
const { P } = require('./privilege.service');
const { HttpError, ValidationError, ConflictError } = require('../utils/http-errors');

const VERSION = /^[0-9a-f]{16}$/i;
// DICOM Accession Number (0008,0050): up to 16 characters, no backslash or control characters.
const ACCESSION = /^[A-Za-z0-9._-]{1,16}$/;
const LIST_LIMIT = 2000;

const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const forbidden = (m) => new HttpError(403, 'FORBIDDEN', m);
const notFound = () => new HttpError(404, 'NOT_FOUND', 'Order not found.');
const staleError = () => new HttpError(409, 'STALE', 'Someone else changed this order after you opened it. Close it and open it again to see the latest details.');

/** Field validator: one message per field, blank -> null. */
function reader(src) {
  const errors = {};
  const values = {};
  const fail = (k, m) => {
    if (!errors[k]) errors[k] = m;
  };
  const has = (k) => Object.prototype.hasOwnProperty.call(src, k);
  return {
    src,
    values,
    errors,
    fail,
    has,
    text(key, label, { required = false, max, pattern, patternMessage, multiline = false } = {}) {
      const raw = src[key];
      if (raw !== undefined && raw !== null && typeof raw !== 'string') return fail(key, `${label} is invalid.`);
      let v = (raw ?? '').trim();
      if (!multiline) v = v.replace(/\s+/g, ' ');
      if (!v) {
        if (required) fail(key, `${label} is required.`);
        values[key] = null;
        return;
      }
      if (max && v.length > max) fail(key, `${label} must be ${max} characters or fewer.`);
      else if (pattern && !pattern.test(v)) fail(key, patternMessage || `${label} is invalid.`);
      values[key] = v;
    },
    id(key, label, { required = false } = {}) {
      const raw = src[key];
      if (raw === undefined || raw === null || raw === '') {
        if (required) fail(key, `Choose ${label}.`);
        values[key] = null;
        return;
      }
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) return fail(key, `Choose ${label} from the list.`);
      values[key] = n;
    },
    /** Accepts an ISO date-time with an offset or Z; stored as UTC. */
    dateTime(key, label, { required = false } = {}) {
      const raw = src[key];
      if (raw === undefined || raw === null || raw === '') {
        if (required) fail(key, `${label} is required.`);
        values[key] = null;
        return;
      }
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) {
        return fail(key, `${label} must be a valid date and time.`);
      }
      const d = new Date(raw);
      if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1900 || d.getUTCFullYear() > 2200) return fail(key, `${label} must be a valid date and time.`);
      values[key] = d.toISOString();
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

const RULES = {
  accessionNumber: (f) =>
    f.text('accessionNumber', 'Accession number', { max: 16, pattern: ACCESSION, patternMessage: 'Use up to 16 letters, digits, dots, hyphens or underscores.' }),
  imagingCenterName: (f) => f.text('imagingCenterName', 'Imaging center', { max: 200 }),
  orderStatusId: (f) => f.id('orderStatusId', 'a status', { required: true }),
  orderPriorityId: (f) => f.id('orderPriorityId', 'a priority', { required: true }),
  procedureCodeId: (f) => f.id('procedureCodeId', 'a procedure'),
  diagnosisCodeId: (f) => f.id('diagnosisCodeId', 'a diagnosis'),
  orderDescription: (f) => f.text('orderDescription', 'Order description', { max: 300 }),
  orderDateTime: (f) => f.dateTime('orderDateTime', 'Order date and time', { required: true }),
  studyDateTime: (f) => f.dateTime('studyDateTime', 'Study date and time'),
  history: (f) => f.text('history', 'History', { max: 4000, multiline: true }),
  comments: (f) => f.text('comments', 'Comments', { max: 4000, multiline: true }),
  clinicalNotes: (f) => f.text('clinicalNotes', 'Clinical notes', { max: 100000, multiline: true }),
  chargePosted: (f) => f.bool('chargePosted', 'Charge posted', false),
  ...Object.fromEntries(orders.CUSTOM_SHORT.map((n) => [`customField${n}`, (f) => f.text(`customField${n}`, `Custom field ${n}`, { max: 400 })])),
  ...Object.fromEntries(orders.CUSTOM_LONG.map((n) => [`customField${n}`, (f) => f.text(`customField${n}`, `Custom field ${n}`, { max: 1000000, multiline: true })])),
};

/* ---------- Visit (encounter) fields: sent flat as visitDescription, visitHeight, ... ---------- */

// HL7 PV1-2 patient class codes.
const PATIENT_CLASSES = { I: 'Inpatient', O: 'Outpatient', E: 'Emergency', P: 'Preadmit', R: 'Recurring patient', B: 'Obstetrics', C: 'Commercial account', N: 'Not applicable', U: 'Unknown' };
const BP = /^\d{2,3}\/\d{2,3}$/;

/** Reads a decimal with one place that must be > 0 and <= max. */
function decimalRule(key, label, max, unit) {
  return (f) => {
    const raw = f.src[key];
    if (raw === undefined || raw === null || raw === '') {
      f.values[key] = null;
      return;
    }
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,4}(\.\d)?$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
    if (!Number.isFinite(n) || n <= 0 || n > max || Math.abs(n * 10 - Math.round(n * 10)) > 1e-9) {
      f.fail(key, `${label} must be a number above 0 and up to ${max} ${unit}, with at most one decimal.`);
      return;
    }
    f.values[key] = Math.round(n * 10) / 10;
  };
}

const VISIT_RULES = {
  visitDescription: (f) => f.text('visitDescription', 'Visit description', { max: 400 }),
  visitDateTime: (f) => f.dateTime('visitDateTime', 'Visit date and time'),
  visitHeight: decimalRule('visitHeight', 'Height', 300, 'cm'),
  visitWeight: decimalRule('visitWeight', 'Weight', 700, 'kg'),
  visitBp: (f) => f.text('visitBp', 'Blood pressure', { max: 20, pattern: BP, patternMessage: 'Use the form 120/80 (systolic/diastolic, mmHg).' }),
  visitPatientClass: (f) => {
    const raw = f.src.visitPatientClass;
    if (raw === undefined || raw === null || raw === '') f.values.visitPatientClass = null;
    else if (typeof raw !== 'string' || !PATIENT_CLASSES[raw]) f.fail('visitPatientClass', 'Choose a patient class from the list.');
    else f.values.visitPatientClass = raw;
  },
};
// Form field -> repository key (VISIT_COLUMNS).
const VISIT_KEYS = { visitDescription: 'description', visitDateTime: 'dateTime', visitHeight: 'height', visitWeight: 'weight', visitBp: 'bp', visitPatientClass: 'patientClass' };

/** Moves the visit fields out of `values` into { description, dateTime, ... }, leaving the order fields behind. */
function takeVisitFields(values) {
  const fields = {};
  for (const [flat, key] of Object.entries(VISIT_KEYS)) {
    if (Object.prototype.hasOwnProperty.call(values, flat)) {
      fields[key] = values[flat];
      delete values[flat];
    }
  }
  return fields;
}

const sameVisitValue = (key, a, b) => {
  if (key === 'dateTime') return (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);
  if (key === 'height' || key === 'weight') return (a === null || a === undefined ? null : Number(a)) === (b === null || b === undefined ? null : Number(b));
  return (a ?? null) === (b ?? null);
};

/** The patient's visits at this hospital, for the "add to an existing visit" picker. */
async function listVisits(actor, hospitalId, internalPatientId) {
  if (!access.can(actor.access, P.ORDERS_ADD, hospitalId) && !access.can(actor.access, P.ORDERS_EDIT, hospitalId)) {
    throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
  }
  const patient = Number(internalPatientId);
  if (!Number.isInteger(patient) || patient < 1) return [];
  return orders.listVisits(hospitalId, patient);
}

const MAX_DIAGNOSES = 10;

/**
 * The order's diagnosis codes, first = primary: `diagnosisCodeIds` (an array) when sent, else the single
 * `diagnosisCodeId` of older clients. Returns undefined when neither is present. Keeps dbo.Orders.DiagnosisCodeId on the primary.
 */
function readDiagnosisIds(f) {
  const raw = f.has('diagnosisCodeIds') ? f.src.diagnosisCodeIds : f.has('diagnosisCodeId') ? [f.src.diagnosisCodeId] : undefined;
  if (raw === undefined) return undefined;
  const list = raw === null ? [] : raw;
  if (!Array.isArray(list)) return f.fail('diagnosisCodeIds', 'Diagnoses are invalid.');
  const ids = [];
  for (const item of list) {
    if (item === null || item === undefined || item === '') continue;
    const n = Number(item);
    if (!Number.isInteger(n) || n < 1) return f.fail('diagnosisCodeIds', 'Choose diagnoses from the list.');
    if (!ids.includes(n)) ids.push(n);
  }
  if (ids.length > MAX_DIAGNOSES) return f.fail('diagnosisCodeIds', `An order can have at most ${MAX_DIAGNOSES} diagnoses.`);
  f.values.diagnosisCodeId = ids[0] ?? null;
  return ids;
}

/** Every chosen diagnosis must be the hospital's own, and active unless the order already had it. */
function checkDiagnoses(f, lists, ids, currentIds) {
  for (const id of ids || []) {
    const row = lists.diagnoses.find((d) => d.id === id);
    if (!row) return f.fail('diagnosisCodeIds', 'Choose one of this hospital\'s diagnosis codes.');
    if (!row.isActive && !currentIds.includes(id)) return f.fail('diagnosisCodeIds', `${row.code} is inactive. Choose another.`);
  }
}

/** A visit the order may join: it must belong to the same hospital and patient. */
async function requireOwnVisit(visitId, hospitalId, internalPatientId) {
  const visit = await orders.getVisit(visitId);
  if (!visit || visit.hospitalId !== hospitalId || visit.internalPatientId !== internalPatientId) {
    throw new ValidationError({ visitId: 'Choose one of this patient\'s visits at this hospital.' });
  }
  return visit;
}

/**
 * Status, priority and codes must be the hospital's own (and active, unless the order already had that value);
 * the imaging center must be one of the hospital's. `current` is the order being edited, or null.
 */
async function checkAgainstLists(f, hospitalId, current, diagnosisIds) {
  const lists = await orders.getOrderLists(hospitalId);
  const checks = [
    ['orderStatusId', lists.statuses, 'Choose one of this hospital\'s statuses.'],
    ['orderPriorityId', lists.priorities, 'Choose one of this hospital\'s priorities.'],
    ['procedureCodeId', lists.procedures, 'Choose one of this hospital\'s procedure codes.'],
  ];
  for (const [key, rows, message] of checks) {
    const id = f.values[key];
    if (id === null || id === undefined || f.errors[key]) continue;
    const row = rows.find((r) => r.id === id);
    if (!row) f.fail(key, message);
    else if (!row.isActive && current?.[key] !== id) f.fail(key, 'This entry is inactive. Choose another.');
  }
  checkDiagnoses(f, lists, diagnosisIds, (current?.diagnoses || []).map((d) => d.id));
  const center = f.values.imagingCenterName;
  if (center && !f.errors.imagingCenterName && center !== current?.imagingCenterName) {
    const match = lists.imagingCenters.find((c) => c.name.toLowerCase() === center.toLowerCase());
    if (!match) f.fail('imagingCenterName', 'Choose one of this hospital\'s imaging centers.');
    else f.values.imagingCenterName = match.name;
  }
}

function translateSqlError(err) {
  const number = err.number ?? err.originalError?.info?.number;
  const message = String(err.message || '');
  if ((number === 2627 || number === 2601) && message.includes('UX_Orders_Hospital_Accession')) {
    return new ConflictError({ accessionNumber: 'This hospital already has an order with this accession number.' });
  }
  if (number === 547) return new ValidationError(undefined, 'The database rejected one of the values. Check the details and try again.');
  return err;
}

const readVersion = (raw) => {
  if (typeof raw !== 'string' || !VERSION.test(raw)) throw new HttpError(400, 'BAD_REQUEST', 'The record version is missing. Reload the page and try again.');
  return raw.toLowerCase();
};

const readVisitVersion = (raw) => {
  if (typeof raw !== 'string' || !VERSION.test(raw)) throw new HttpError(400, 'BAD_REQUEST', 'The visit version is missing. Reload the page and try again.');
  return raw.toLowerCase();
};

/* ---------- Access: every check is "privilege at the order's hospital" ---------- */

const hospitalsWith = (actor, code) => (actor.access.systemAdmin ? null : access.hospitalsWith(actor.access, code));

function permissionsFor(actor, hospitalId) {
  return {
    edit: access.can(actor.access, P.ORDERS_EDIT, hospitalId),
    delete: access.can(actor.access, P.ORDERS_DELETE, hospitalId),
    viewResults: access.can(actor.access, P.ORDER_RESULTS_VIEW, hospitalId),
    viewAudit: access.can(actor.access, P.ORDERS_AUDIT, hospitalId),
    viewDocuments: access.can(actor.access, P.ORDER_DOCUMENTS_VIEW, hospitalId),
    addDocuments: access.can(actor.access, P.ORDER_DOCUMENTS_ADD, hospitalId),
    deleteDocuments: access.can(actor.access, P.ORDER_DOCUMENTS_DELETE, hospitalId),
  };
}

/** Adds the actor's permissions; the result summary is shown only where they may open results. */
function withPermissions(actor, order) {
  const permissions = permissionsFor(actor, order.hospitalId);
  return { ...order, result: permissions.viewResults ? order.result : null, permissions };
}

async function loadVisible(actor, id) {
  const order = await orders.getOrder(id);
  if (!order || !access.can(actor.access, P.ORDERS_ACCESS, order.hospitalId)) throw notFound();
  return order;
}

/** Active hospitals where the actor holds `code`, for the hospital picker. */
async function hospitalsFor(actor, code) {
  const scope = hospitalsWith(actor, code);
  return (await directory.listHospitals(scope)).filter((h) => h.isActive).map((h) => ({ id: h.id, name: h.name }));
}

/** query: { hospital?: id, from?: ISO, to?: ISO, q?: text }. Without a hospital, every hospital the actor can see. */
async function list(actor, query) {
  const q = asObject(query);
  let scope = hospitalsWith(actor, P.ORDERS_ACCESS);
  if (scope === null) scope = (await directory.listHospitals()).map((h) => h.id);
  if (q.hospital !== undefined && q.hospital !== '') {
    const id = Number(q.hospital);
    if (!Number.isInteger(id) || !scope.includes(id)) throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
    scope = [id];
  }
  const date = (v) => (typeof v === 'string' && v && !Number.isNaN(new Date(v).getTime()) ? new Date(v) : null);
  const term = typeof q.q === 'string' ? q.q.trim().slice(0, 100) : '';
  const rows = scope.length ? await orders.listOrders({ hospitalIds: scope, from: date(q.from), to: date(q.to), term: term || null, limit: LIST_LIMIT + 1 }) : [];
  return {
    orders: rows.slice(0, LIST_LIMIT).map((o) => withPermissions(actor, o)),
    truncated: rows.length > LIST_LIMIT,
    canAddAt: access.canAnywhere(actor.access, P.ORDERS_ADD) ? hospitalsWith(actor, P.ORDERS_ADD) : [],
  };
}

async function get(actor, id) {
  const order = await loadVisible(actor, id);
  await studyAudit(actor, id, 'VIEWED', { dedupeMinutes: VIEW_DEDUPE_MINUTES });
  return withPermissions(actor, order);
}

/** The lists the order form needs for one hospital. Needs ORDERS_ACCESS there. */
async function formLists(actor, hospitalId) {
  if (!access.can(actor.access, P.ORDERS_ACCESS, hospitalId) && !access.can(actor.access, P.ORDERS_ADD, hospitalId)) {
    throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
  }
  return orders.getOrderLists(hospitalId);
}

/** body: { hospitalId, internalPatientId, ...fields }. */
async function create(actor, body) {
  const src = asObject(body);
  const hospitalId = Number(src.hospitalId);
  const internalPatientId = Number(src.internalPatientId);
  const errors = {};
  if (!Number.isInteger(hospitalId) || hospitalId < 1) errors.hospitalId = 'Choose the hospital this order is for.';
  if (!Number.isInteger(internalPatientId) || internalPatientId < 1) errors.internalPatientId = 'Choose a patient.';
  if (Object.keys(errors).length) throw new ValidationError(errors);

  if (!access.can(actor.access, P.ORDERS_ADD, hospitalId)) throw forbidden('You do not have the "Can add orders" privilege at this hospital.');
  const hospital = (await directory.listHospitals([hospitalId]))[0];
  if (!hospital) throw new ValidationError({ hospitalId: 'Choose the hospital this order is for.' });
  if (!hospital.isActive) throw new ValidationError({ hospitalId: `${hospital.name} is marked inactive.` });

  // The patient must be registered at or have visited this hospital, and the actor must be able to see them there.
  const patientHospitals = await orders.patientHospitalIds(internalPatientId);
  if (!patientHospitals.includes(hospitalId) || !access.can(actor.access, P.PATIENTS_ACCESS, hospitalId)) {
    throw new ValidationError({ internalPatientId: `Choose a patient registered at or seen in ${hospital.name}.` });
  }

  const f = reader(src);
  for (const rule of Object.values(RULES)) rule(f);
  const diagnosisIds = readDiagnosisIds(f) ?? [];
  await checkAgainstLists(f, hospitalId, null, diagnosisIds);
  const players = {};
  for (const key of Object.keys(PLAYER_LABELS)) {
    const player = await readProvider(f, key, src[key], hospitalId);
    if (player) players[key] = player;
  }

  // Visit: join one of the patient's visits (visitId), or open a new one (numbered by the database) with these details.
  let visit;
  const joinId = src.visitId === undefined || src.visitId === null || src.visitId === '' ? null : Number(src.visitId);
  if (joinId !== null) {
    if (!Number.isInteger(joinId) || joinId < 1) throw new ValidationError({ visitId: 'Choose one of this patient\'s visits at this hospital.' });
    await requireOwnVisit(joinId, hospitalId, internalPatientId);
    visit = { id: joinId };
  } else {
    for (const rule of Object.values(VISIT_RULES)) rule(f);
  }
  const values = f.done();
  if (!values.accessionNumber) delete values.accessionNumber;
  if (!visit) visit = { fields: Object.fromEntries(Object.entries(takeVisitFields(values)).filter(([, v]) => v !== null)) };

  let id;
  try {
    id = await orders.createOrder(hospitalId, internalPatientId, values, actor.id, players, visit, diagnosisIds);
  } catch (err) {
    throw translateSqlError(err);
  }
  if (!id) throw new ValidationError({ internalPatientId: 'This patient no longer exists.' });
  const created = await orders.getOrder(id);
  return { id, accessionNumber: created.accessionNumber, patientName: created.patientName, visitNumber: created.visit?.number ?? null };
}

/** body: { version, changes } — only the changed fields. */
async function update(actor, id, body) {
  const src = asObject(body);
  const version = readVersion(src.version);
  const current = await loadVisible(actor, id);
  if (!permissionsFor(actor, current.hospitalId).edit) throw forbidden('You do not have the "Can edit orders" privilege at this hospital.');
  if (current.version !== version) throw staleError();

  const changes = asObject(src.changes);
  const f = reader(changes);
  for (const [key, rule] of Object.entries(RULES)) if (f.has(key)) rule(f);
  const diagnosisIds = readDiagnosisIds(f);
  if (f.has('accessionNumber') && !f.values.accessionNumber && !f.errors.accessionNumber) f.fail('accessionNumber', 'Accession number is required.');
  await checkAgainstLists(f, current.hospitalId, current, diagnosisIds);
  // Only the players named in `changes` are touched: null removes one, an unchanged one is left alone.
  const players = {};
  for (const key of Object.keys(PLAYER_LABELS)) {
    if (!Object.prototype.hasOwnProperty.call(changes, key)) continue;
    const player = await readProvider(f, key, changes[key], current.hospitalId);
    if (!sameProvider(player, current[key])) players[key] = player;
  }

  // Visit: move the order to another of the patient's visits (visitId), or edit the details of its own visit.
  for (const [flat, rule] of Object.entries(VISIT_RULES)) if (f.has(flat)) rule(f);
  let moveTo;
  if (f.has('visitId')) {
    const raw = changes.visitId;
    const target = raw === null || raw === '' ? null : Number(raw);
    if (target === null) {
      if (current.visitId) f.fail('visitId', 'An order must stay in a visit. Choose another visit or leave it as it is.');
    } else if (!Number.isInteger(target) || target < 1) f.fail('visitId', 'Choose one of this patient\'s visits at this hospital.');
    else if (target !== current.visitId) moveTo = target;
  }
  const values = f.done();
  const visitFields = takeVisitFields(values);
  const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => k !== 'visitId' && (v ?? null) !== (current[k] ?? null)));

  const currentIds = current.diagnoses.map((d) => d.id);
  const diagnoses = diagnosisIds && diagnosisIds.join() !== currentIds.join() ? diagnosisIds : undefined;
  let visitUpdate = null;
  const changedVisit = Object.fromEntries(Object.entries(visitFields).filter(([k, v]) => !sameVisitValue(k, v, current.visit?.[k])));
  if (moveTo) {
    if (Object.keys(changedVisit).length) throw new ValidationError({ visitId: 'Save the move to another visit first, then edit that visit\'s details.' });
    await requireOwnVisit(moveTo, current.hospitalId, current.internalPatientId);
    changed.visitId = moveTo;
  } else if (Object.keys(changedVisit).length) {
    if (current.visit) {
      visitUpdate = { mode: 'update', id: current.visit.id, version: readVisitVersion(changes.visitVersion), fields: changedVisit };
    } else {
      visitUpdate = { mode: 'create', fields: Object.fromEntries(Object.entries(changedVisit).filter(([, v]) => v !== null)) };
    }
  }
  if (!Object.keys(changed).length && !Object.keys(players).length && !visitUpdate && !diagnoses) return { unchanged: true, id };

  let newVersion;
  try {
    newVersion = await orders.updateOrder(id, changed, version, actor.id, players, visitUpdate, diagnoses, current.hospitalId);
  } catch (err) {
    throw translateSqlError(err);
  }
  if (!newVersion) throw staleError();
  return {
    id,
    changedFields: [...Object.keys(changed), ...Object.keys(changedVisit).map((k) => `visit.${k}`), ...Object.keys(players), ...(diagnoses ? ['diagnosisCodeIds'] : [])],
  };
}

/* ---------- Players on the order (dbo.OrderProviders; PlayerType = position in this list) ---------- */

// Field name -> how the person is called in messages. Types: 0 ordering physician, 1 reading physician,
// 2 lab technician, 3 imaging technologist (see PLAYERS in the repository).
const PLAYER_LABELS = {
  orderingPhysician: 'ordering physician',
  readingPhysician: 'reading physician',
  labTechnician: 'lab technician',
  imagingTechnologist: 'imaging technologist',
};

const NPI = /^\d{10}$/;
const PROVIDER_NAME = /^[\p{L}\p{M}' .,()-]+$/u;

/**
 * Reads body[field] (one of PLAYER_LABELS): null (remove), { userId } (an HScale user at this hospital), or free text
 * { lastName, firstName?, middleName?, npi? }. Returns null, { userId } or the free-text names; errors go on
 * that field.
 */
async function readProvider(f, field, raw, hospitalId) {
  if (raw === undefined || raw === null || raw === '') return null;
  const label = PLAYER_LABELS[field];
  const fail = (m) => {
    f.fail(field, m);
    return null;
  };
  if (typeof raw !== 'object' || Array.isArray(raw)) return fail(`Choose the ${label} from the list or type a name.`);
  if (raw.userId !== undefined && raw.userId !== null) {
    const userId = Number(raw.userId);
    if (!Number.isInteger(userId) || userId < 1) return fail(`Choose the ${label} from the list.`);
    const found = (await orders.searchPhysiciansById(userId, [hospitalId]))[0];
    if (!found) return fail('That user is not active at this hospital. Choose another or type the name.');
    return { userId };
  }
  const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max + 1) : '');
  const lastName = clean(raw.lastName, 100);
  const firstName = clean(raw.firstName, 100);
  const middleName = clean(raw.middleName, 100);
  const npi = clean(raw.npi, 10);
  if (!lastName && !firstName) return fail(`Type the ${label}'s name.`);
  if ([lastName, firstName, middleName].some((v) => v.length > 100)) return fail('Names must be 100 characters or fewer.');
  if ([lastName, firstName, middleName].some((v) => v && !PROVIDER_NAME.test(v))) return fail('Use letters, spaces, apostrophes, dots, commas or hyphens in the name.');
  if (npi && !NPI.test(npi)) return fail('The NPI is 10 digits.');
  return { lastName: lastName || null, firstName: firstName || null, middleName: middleName || null, npi: npi || null };
}

const sameProvider = (next, current) => {
  if (!next || !current) return !next && !current;
  if (next.userId) return next.userId === current.userId;
  return !current.userId && ['lastName', 'firstName', 'middleName', 'npi'].every((k) => (next[k] ?? null) === (current[k] ?? null));
};

/** Users matching any part of a name, user name or NPI, at the hospital, for the ordering physician picker. */
async function searchPhysicians(actor, hospitalId, term) {
  if (!access.can(actor.access, P.ORDERS_ADD, hospitalId) && !access.can(actor.access, P.ORDERS_EDIT, hospitalId)) {
    throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
  }
  const t = typeof term === 'string' ? term.trim().replace(/\s+/g, ' ').slice(0, 100) : '';
  if (t.length < 2) return [];
  return orders.searchPhysicians(t.replace(/[%_[]/g, '[$&]'), [hospitalId]);
}

async function remove(actor, id, rawVersion) {
  const version = readVersion(rawVersion);
  const current = await loadVisible(actor, id);
  if (!permissionsFor(actor, current.hospitalId).delete) throw forbidden('You do not have the "Can delete orders" privilege at this hospital.');
  const { result, paths } = await orders.deleteOrder(id, version, actor.id);
  if (result === 'NOT_FOUND') throw notFound();
  if (result === 'STALE') throw staleError();
  for (const p of paths) await fileStore.remove(p);
  return { id, accessionNumber: current.accessionNumber };
}

/** Patients the actor can order for at `hospitalId`, matching `term`. */
async function searchPatients(actor, hospitalId, term) {
  if (!access.can(actor.access, P.ORDERS_ADD, hospitalId) || !access.can(actor.access, P.PATIENTS_ACCESS, hospitalId)) {
    throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
  }
  const t = typeof term === 'string' ? term.trim().slice(0, 100) : '';
  if (t.length < 2) return [];
  return (await patients.searchPatients({ term: t, hospitalIds: [hospitalId], limit: 20 })).map((p) => ({
    id: p.id,
    patientId: p.patientId,
    name: `${p.lastName}, ${p.firstName}`,
    dateOfBirth: p.dateOfBirth,
    sex: p.sex,
  }));
}

/* ---------- Results (received over HL7; read-only here) ---------- */

const RESULT_STATUS_NAMES = {
  F: 'Final',
  C: 'Corrected',
  P: 'Preliminary',
  A: 'Partial',
  R: 'Not verified',
  S: 'Scheduled',
  I: 'Pending',
  O: 'Ordered',
  X: 'Cancelled',
  Y: 'No order',
  Z: 'No record',
};

/** Opening a result is recorded in both the patient's and the study's audit log. */
async function auditResult(actor, order, detail) {
  try {
    await patients.addAuditEvent({ patientId: order.internalPatientId, type: 'RESULT_VIEWED', userId: actor.id, hospitalId: order.hospitalId, detail });
  } catch (err) {
    logger.error(`Could not write RESULT_VIEWED audit event for order ${order.id}`, err);
  }
  await studyAudit(actor, order.id, 'RESULT_VIEWED', { detail });
}

async function loadForResults(actor, orderId) {
  const order = await loadVisible(actor, orderId);
  if (!permissionsFor(actor, order.hospitalId).viewResults) throw forbidden('You do not have the "Can view order results" privilege at this hospital.');
  return order;
}

/** The order's results, newest (current) first. Opening them is recorded in the patient's audit log. */
async function listResults(actor, orderId) {
  const order = await loadForResults(actor, orderId);
  const results = (await orders.listResults(orderId)).map((r) => ({ ...r, statusName: RESULT_STATUS_NAMES[r.status] || r.status }));
  if (results.length) await auditResult(actor, order, `Results opened for order ${order.accessionNumber} (${results.length})`);
  return {
    order: { id: order.id, accessionNumber: order.accessionNumber, patientName: order.patientName, patientId: order.patientId, procedureCode: order.procedureCode, orderDescription: order.orderDescription, hospitalName: order.hospitalName },
    results,
  };
}

/**
 * The PDF of one result of the order: `pdf` (bytes, from HL7) or `file` (full path of an uploaded report).
 */
async function getResultPdf(actor, orderId, resultId) {
  const order = await loadForResults(actor, orderId);
  const result = await orders.getResultPdf(resultId);
  if (!result || result.orderId !== orderId || (!result.pdf && !result.documentPath)) throw new HttpError(404, 'NOT_FOUND', 'Result not found.');
  let file = null;
  if (!result.pdf) {
    file = await fileStore.readable(result.documentPath);
    if (!file) throw new HttpError(410, 'FILE_MISSING', 'The file for this report is no longer on the server.');
  }
  await auditResult(actor, order, `Result PDF opened for order ${order.accessionNumber}${result.title ? `: ${result.title}` : ''}`);
  return { order, result, file };
}

/* ---------- Order documents ---------- */

// 'Report' also becomes the order's result (a report that did not arrive over HL7); it must be a PDF.
const ORDER_DOCUMENT_TYPES = ['Report', 'Order form', 'Consent form', 'Requisition', 'Prior report', 'Referral', 'Insurance', 'Clinical note', 'Other'];

async function loadForDocuments(actor, orderId, permission, message) {
  const order = await loadVisible(actor, orderId);
  if (!permissionsFor(actor, order.hospitalId)[permission]) throw forbidden(message);
  return order;
}

async function listDocuments(actor, orderId) {
  await loadForDocuments(actor, orderId, 'viewDocuments', 'You do not have the "Can view order documents" privilege at this hospital.');
  return (await orders.listDocuments(orderId)).map(({ path: _path, ...doc }) => doc);
}

/** file: multer memory file. body: { title, type }. */
async function addDocument(actor, orderId, file, body) {
  const order = await loadForDocuments(actor, orderId, 'addDocuments', 'You do not have the "Can add order documents" privilege at this hospital.');
  const src = asObject(body);
  const errors = {};
  const title = typeof src.title === 'string' ? src.title.trim().replace(/\s+/g, ' ') : '';
  if (!title) errors.title = 'Give the document a title.';
  else if (title.length > 200) errors.title = 'Use 200 characters or fewer.';
  if (!ORDER_DOCUMENT_TYPES.includes(src.type)) errors.type = 'Choose a document type.';
  if (!file) errors.file = 'Choose a file or scan a document.';
  const mime = file ? fileStore.detectType(file.buffer, file.mimetype) : null;
  if (file && !mime) errors.file = 'Only PDF, JPEG, PNG and TIFF files can be added to an order.';
  else if (src.type === 'Report' && mime && mime !== 'application/pdf') errors.file = 'A report must be a PDF file.';
  if (Object.keys(errors).length) throw new ValidationError(errors);

  // Stored under <documents>/orders/<internal order id>/ with a random name; the original name is kept in the row.
  const stored = await fileStore.save(['orders', orderId], file.buffer, mime);
  try {
    const id = await orders.addDocument({
      orderId,
      type: src.type,
      title,
      path: stored,
      fileName: path.basename(String(file.originalname || '')).slice(0, 255) || null,
      mimeType: mime,
      sizeBytes: file.size,
      actorId: actor.id,
    });
    if (!id) throw notFound();
    return { id, title, type: src.type, accessionNumber: order.accessionNumber, isReport: src.type === 'Report' };
  } catch (err) {
    await fileStore.remove(stored);
    throw err;
  }
}

async function getDocumentFile(actor, orderId, documentId) {
  const doc = await orders.getDocument(documentId);
  if (!doc || doc.orderId !== orderId) throw new HttpError(404, 'NOT_FOUND', 'Document not found.');
  await loadForDocuments(actor, orderId, 'viewDocuments', 'You do not have the "Can view order documents" privilege at this hospital.');
  const full = await fileStore.readable(doc.path);
  if (!full) throw new HttpError(410, 'FILE_MISSING', 'The file for this document is no longer on the server.');
  await studyAudit(actor, orderId, 'DOCUMENT_VIEWED', { detail: `${doc.title} (${doc.type})` });
  return { doc, full };
}

/** Deleting a Report document also removes the result it created. */
async function deleteDocument(actor, orderId, documentId) {
  const doc = await orders.getDocument(documentId);
  if (!doc || doc.orderId !== orderId) throw new HttpError(404, 'NOT_FOUND', 'Document not found.');
  await loadForDocuments(actor, orderId, 'deleteDocuments', 'You do not have the "Can delete order documents" privilege at this hospital.');
  const stored = await orders.deleteDocument(orderId, documentId, actor.id);
  if (!stored) throw new HttpError(404, 'NOT_FOUND', 'Document not found.');
  await fileStore.remove(stored);
  return { id: documentId, title: doc.title };
}

const documentLookups = () => ({ documentTypes: ORDER_DOCUMENT_TYPES, maxFileMb: config.documents.maxFileMb });

/* ---------- Study audit log ---------- */

// Repeat opens by the same user within this window count as one visit (the order reloads after every save).
const VIEW_DEDUPE_MINUTES = 5;

/** Writes an app-recorded study audit event. A failure is logged but never fails the request it describes. */
async function studyAudit(actor, orderId, type, extra = {}) {
  try {
    await orders.addAuditEvent({ orderId, type, userId: actor.id, ...extra });
  } catch (err) {
    logger.error(`Could not write ${type} study audit event for order ${orderId}`, err);
  }
}

const AUDIT_FIELD_LABELS = {
  AccessionNumber: 'Accession number',
  ImagingCenterName: 'Imaging center',
  OrderDescription: 'Order description',
  OrderDateTime: 'Order date and time',
  StudyDateTime: 'Study date and time',
  ClinicalNotes: 'Clinical notes',
  ChargePosted: 'Charge posted',
  InternalVisitId: 'Visit',
  PatientId: 'Patient ID',
  IssuerOfPatientId: 'Issuer of patient ID',
  ...Object.fromEntries([...orders.CUSTOM_SHORT, ...orders.CUSTOM_LONG].map((n) => [`CustomField${n}`, `Custom field ${n}`])),
};

function auditValue(column, value) {
  if (value === null || value === undefined) return null;
  if (column === 'ChargePosted') return value === 'true' || value === '1' ? 'Yes' : 'No';
  // New rows carry an offset; rows audited before the move to server time are UTC without one.
  if ((column === 'OrderDateTime' || column === 'StudyDateTime') && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) {
    const instant = /(Z|[+-]\d{2}:\d{2})$/.test(value) ? new Date(value) : new Date(`${value.slice(0, 19)}Z`);
    if (!Number.isNaN(instant.getTime())) return { utc: instant.toISOString() };
  }
  return value;
}

/**
 * The order's audit trail, oldest first. Rows written together (one placement or one update) come back as one
 * entry with its field changes. Needs "Can view study audit log" at the order's hospital.
 */
async function getAudit(actor, id) {
  const order = await loadVisible(actor, id);
  if (!permissionsFor(actor, order.hospitalId).viewAudit) throw forbidden('You do not have the "Can view study audit log" privilege at this hospital.');
  await studyAudit(actor, id, 'AUDIT_VIEWED', { dedupeMinutes: VIEW_DEDUPE_MINUTES });

  const entries = [];
  const byChangeSet = new Map();
  for (const e of await orders.listAuditEvents(id)) {
    let entry = byChangeSet.get(e.changeSetId);
    if (!entry) {
      entry = { id: e.id, type: e.type, at: e.at, userName: e.userName, userId: e.userId, hospitalName: e.hospitalName, detail: null, changes: [] };
      byChangeSet.set(e.changeSetId, entry);
      entries.push(entry);
    }
    if (e.column) entry.changes.push({ field: AUDIT_FIELD_LABELS[e.column] || e.column, from: auditValue(e.column, e.oldValue), to: auditValue(e.column, e.newValue) });
    entry.detail ||= e.detail;
  }
  return { accessionNumber: order.accessionNumber, patientName: order.patientName, patientId: order.patientId, entries };
}

module.exports = {
  searchPhysicians,
  list,
  get,
  create,
  update,
  remove,
  formLists,
  hospitalsFor,
  searchPatients,
  listVisits,
  PATIENT_CLASSES,
  listResults,
  getResultPdf,
  getAudit,
  listDocuments,
  addDocument,
  getDocumentFile,
  deleteDocument,
  documentLookups,
};

'use strict';

const facilities = require('../repositories/facility.repository');
const { HttpError, ValidationError, ConflictError } = require('../utils/http-errors');

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ().-]{3,30}$/;
const VERSION = /^[0-9a-f]{16}$/i;
const PHONE_MESSAGE = 'Use digits, spaces and + ( ) - . only.';

const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** Small field validator: collects one message per field, normalises whitespace, blank -> null. */
function reader(src) {
  const errors = {};
  const values = {};
  const fail = (key, message) => {
    if (!errors[key]) errors[key] = message;
  };
  return {
    values,
    fail,
    text(key, label, { required = false, max, pattern, patternMessage, upper = false, lower = false } = {}) {
      const raw = src[key];
      if (raw !== undefined && raw !== null && typeof raw !== 'string') return fail(key, `${label} is invalid.`);
      let value = (raw ?? '').trim().replace(/\s+/g, ' ');
      if (upper) value = value.toUpperCase();
      if (lower) value = value.toLowerCase();
      if (!value) {
        if (required) fail(key, `${label} is required.`);
        values[key] = null;
        return;
      }
      if (max && value.length > max) fail(key, `${label} must be ${max} characters or fewer.`);
      else if (pattern && !pattern.test(value)) fail(key, patternMessage || `${label} is invalid.`);
      values[key] = value;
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

const ADDRESS_RULES = {
  addressLine1: (f) => f.text('addressLine1', 'Address line 1', { max: 200 }),
  addressLine2: (f) => f.text('addressLine2', 'Address line 2', { max: 200 }),
  city: (f) => f.text('city', 'City', { max: 100 }),
  stateProvince: (f) => f.text('stateProvince', 'State / Province', { max: 100 }),
  postalCode: (f) => f.text('postalCode', 'Postal code', { max: 20 }),
  country: (f) => f.text('country', 'Country', { max: 100 }),
};

const CONTACT_RULES = {
  contactName: (f) => f.text('contactName', 'Contact name', { max: 150 }),
  contactTitle: (f) => f.text('contactTitle', 'Contact title', { max: 100 }),
  contactPhone: (f) => f.text('contactPhone', 'Contact phone', { max: 30, pattern: PHONE, patternMessage: PHONE_MESSAGE }),
  contactEmail: (f) =>
    f.text('contactEmail', 'Contact email', { max: 256, lower: true, pattern: EMAIL, patternMessage: 'Enter a valid email address.' }),
};

/** One rule per field in HOSPITAL_COLUMNS. */
const HOSPITAL_RULES = {
  name: (f) => f.text('name', 'Hospital name', { required: true, max: 200 }),
  issuerOfPatientId: (f) =>
    f.text('issuerOfPatientId', 'Issuer of Patient ID', {
      required: true,
      max: 64,
      pattern: /^[^\\]+$/,
      patternMessage: 'The issuer cannot contain a backslash (\\).',
    }),
  isActive: (f) => f.bool('isActive', 'Active', true),
  ...ADDRESS_RULES,
  ...CONTACT_RULES,
};

/** One rule per field in FACILITY_COLUMNS; modalities are checked separately. */
const FACILITY_RULES = {
  name: (f) => f.text('name', 'Imaging center name', { required: true, max: 200 }),
  isActive: (f) => f.bool('isActive', 'Active', true),
  ...ADDRESS_RULES,
  ...CONTACT_RULES,
};

function applyRules(f, rules, src, partial) {
  for (const [key, rule] of Object.entries(rules)) {
    if (!partial || Object.prototype.hasOwnProperty.call(src, key)) rule(f);
  }
}

async function readModalities(f, raw) {
  if (!Array.isArray(raw) || raw.some((c) => typeof c !== 'string')) {
    f.fail('modalities', 'Choose the modalities from the list.');
    return null;
  }
  const known = new Set((await facilities.listModalities()).map((m) => m.code));
  const codes = [...new Set(raw.map((c) => c.trim().toUpperCase()))];
  const unknown = codes.filter((c) => !known.has(c));
  if (unknown.length) {
    f.fail('modalities', `Unknown modality: ${unknown.join(', ')}.`);
    return null;
  }
  return codes.sort();
}

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

function diff(values, current) {
  const changed = {};
  for (const [key, value] of Object.entries(values)) {
    const before = current[key] ?? null;
    if (Array.isArray(value) ? !sameList(value, before || []) : value !== before) changed[key] = value;
  }
  return changed;
}

function readVersion(src) {
  if (typeof src.version !== 'string' || !VERSION.test(src.version)) {
    throw new HttpError(400, 'BAD_REQUEST', 'The record version is missing. Reload the page and try again.');
  }
  return src.version.toLowerCase();
}

const staleError = () =>
  new HttpError(409, 'STALE', 'Someone else changed this record after you opened it. Close it and open it again to see the latest details.');

function translateSqlError(err) {
  const number = err.number ?? err.originalError?.info?.number;
  const message = String(err.message || '');
  if (number === 2627 || number === 2601) {
    if (message.includes('UQ_Hospitals_HospitalName')) return new ConflictError({ name: 'A hospital with this name already exists.' });
    if (message.includes('UQ_Hospitals_IssuerOfPatientId'))
      return new ConflictError({ issuerOfPatientId: 'Another hospital already uses this Issuer of Patient ID.' });
    if (message.includes('UX_ImagingFacilities_Hospital_FacilityName'))
      return new ConflictError({ name: 'This hospital already has an imaging center with this name.' });
  }
  if (number === 547) return new ValidationError(undefined, 'The database rejected one of the values. Check the details and try again.');
  return err;
}

/* ---------- Hospitals ---------- */

async function getHospital(id) {
  const hospital = await facilities.getHospital(id);
  if (!hospital) throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
  return hospital;
}

async function createHospital(body, actor) {
  const src = asObject(body);
  const f = reader(src);
  applyRules(f, HOSPITAL_RULES, src, false);
  const values = f.done();
  try {
    const id = await facilities.createHospital(values, actor.id);
    return { id, name: values.name, issuerOfPatientId: values.issuerOfPatientId };
  } catch (err) {
    throw translateSqlError(err);
  }
}

async function updateHospital(id, body, actor) {
  const src = asObject(body);
  const version = readVersion(src);
  const changes = asObject(src.changes);
  const current = await getHospital(id);
  if (current.version !== version) throw staleError();

  const f = reader(changes);
  applyRules(f, HOSPITAL_RULES, changes, true);
  const changed = diff(f.done(), current.fields);
  const summary = (h) => ({ id: h.id, name: h.fields.name, issuerOfPatientId: h.fields.issuerOfPatientId });
  if (!Object.keys(changed).length) return { unchanged: true, hospital: summary(current) };

  let newVersion;
  try {
    newVersion = await facilities.updateHospital(id, changed, version, actor.id);
  } catch (err) {
    throw translateSqlError(err);
  }
  if (!newVersion) throw staleError();
  return { hospital: summary(await getHospital(id)), changedFields: Object.keys(changed) };
}

/* ---------- Imaging facilities ---------- */

async function getFacility(id) {
  const facility = await facilities.getFacility(id);
  if (!facility) throw new HttpError(404, 'NOT_FOUND', 'Imaging center not found.');
  return facility;
}

async function createFacility(hospitalId, body, actor) {
  await getHospital(hospitalId);
  const src = asObject(body);
  const f = reader(src);
  applyRules(f, FACILITY_RULES, src, false);
  const modalities = await readModalities(f, src.modalities ?? []);
  const values = f.done();
  try {
    const id = await facilities.createFacility(hospitalId, { ...values, modalities }, actor.id);
    return { id, name: values.name, modalities, hospitalId };
  } catch (err) {
    throw translateSqlError(err);
  }
}

async function updateFacility(id, body, actor) {
  const src = asObject(body);
  const version = readVersion(src);
  const changes = asObject(src.changes);
  const current = await getFacility(id);
  if (current.version !== version) throw staleError();

  const f = reader(changes);
  applyRules(f, FACILITY_RULES, changes, true);
  if (Object.prototype.hasOwnProperty.call(changes, 'modalities')) f.values.modalities = await readModalities(f, changes.modalities);
  const changed = diff(f.done(), current.fields);
  const summary = (x) => ({ id: x.id, name: x.fields.name, modalities: x.fields.modalities });
  if (!Object.keys(changed).length) return { unchanged: true, facility: summary(current) };

  let newVersion;
  try {
    newVersion = await facilities.updateFacility(id, changed, version, actor.id);
  } catch (err) {
    throw translateSqlError(err);
  }
  if (!newVersion) throw staleError();
  return { facility: summary(await getFacility(id)), changedFields: Object.keys(changed) };
}

module.exports = { getHospital, createHospital, updateHospital, getFacility, createFacility, updateFacility };

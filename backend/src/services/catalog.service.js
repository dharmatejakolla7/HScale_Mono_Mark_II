'use strict';

const catalogs = require('../repositories/catalog.repository');
const facilities = require('../repositories/facility.repository');
const { HttpError, ValidationError, ConflictError } = require('../utils/http-errors');

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ().-]{3,30}$/;
const URL = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const VERSION = /^[0-9a-f]{16}$/i;
const PHONE_MESSAGE = 'Use digits, spaces and + ( ) - . only.';

const PROCEDURE_SYSTEMS = ['CPT', 'HCPCS', 'Local'];
const DIAGNOSIS_SYSTEMS = ['ICD-10-CM', 'ICD-10', 'Local'];
const COLORS = ['teal', 'blue', 'violet', 'amber', 'rose', 'green', 'slate'];
const LIST_CODE = [/^[A-Z0-9_]{1,20}$/, 'Use up to 20 capital letters, digits or underscores (e.g. IN_PROGRESS).'];
const PAYER_TYPES = ['Commercial', 'HMO', 'PPO', 'Medicare', 'Medicare Advantage', 'Medicaid', 'Workers Compensation', 'Auto / Liability', 'Government', 'Other'];

// Code formats per code system; "Local" codes are the hospital's own and only need to be short and plain.
const CODE_PATTERNS = {
  CPT: [/^\d{4}[0-9FTU]$/, 'A CPT code is 5 characters: 4 digits, then a digit or F, T or U (e.g. 71046).'],
  HCPCS: [/^[A-V]\d{4}$/, 'A HCPCS Level II code is a letter A–V followed by 4 digits (e.g. Q9967).'],
  'ICD-10-CM': [/^[A-Z]\d[0-9A-Z](\.[0-9A-Z]{1,4})?$/, 'An ICD-10-CM code looks like E11.9 or S52.501A: letter, digit, digit or letter, then an optional dot and up to 4 characters.'],
  'ICD-10': [/^[A-Z]\d[0-9A-Z](\.[0-9A-Z]{1,2})?$/, 'An ICD-10 code looks like J18.9: letter, digit, digit or letter, then an optional dot and up to 2 characters.'],
  Local: [/^[A-Z0-9][A-Z0-9.-]{0,9}$/, 'Use up to 10 letters, digits, dots or hyphens.'],
};

const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** Field validator: one message per field, whitespace normalised, blank -> null. */
function reader(src) {
  const errors = {};
  const values = {};
  const fail = (key, message) => {
    if (!errors[key]) errors[key] = message;
  };
  const has = (key) => Object.prototype.hasOwnProperty.call(src, key);
  return {
    values,
    errors,
    fail,
    text(key, label, { required = false, max, pattern, patternMessage, upper = false, lower = false, multiline = false } = {}) {
      const raw = src[key];
      if (raw !== undefined && raw !== null && typeof raw !== 'string') return fail(key, `${label} is invalid.`);
      let value = (raw ?? '').trim();
      if (!multiline) value = value.replace(/\s+/g, ' ');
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
    choice(key, label, options, { required = false } = {}) {
      this.text(key, label, { required, max: 40 });
      if (values[key] && !options.includes(values[key])) fail(key, `Choose a valid ${label.toLowerCase()}.`);
    },
    number(key, label, { min, max, decimals = 0 }) {
      const raw = src[key];
      if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
        values[key] = null;
        return;
      }
      const text = String(raw).trim();
      const shape = decimals ? new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`) : /^\d+$/;
      if (!shape.test(text)) return fail(key, decimals ? `${label} must be a number with up to ${decimals} decimals.` : `${label} must be a whole number.`);
      const n = Number(text);
      if (n < min || n > max) return fail(key, `${label} must be between ${min} and ${max}.`);
      values[key] = n;
    },
    bool(key, label, fallback) {
      const raw = src[key];
      if (raw === undefined || raw === null) values[key] = fallback;
      else if (typeof raw !== 'boolean') fail(key, `${label} is invalid.`);
      else values[key] = raw;
    },
    has,
    done() {
      if (Object.keys(errors).length) throw new ValidationError(errors);
      return values;
    },
  };
}

const phone = (key, label) => (f) => f.text(key, label, { max: 30, pattern: PHONE, patternMessage: PHONE_MESSAGE });
const email = (key, label) => (f) => f.text(key, label, { max: 256, lower: true, pattern: EMAIL, patternMessage: 'Enter a valid email address.' });
const plain = (key, label, max) => (f) => f.text(key, label, { max });

/** Validation per list: one rule per field, plus `check` for rules that span fields. */
const RULES = {
  'procedure-codes': {
    label: 'procedure code',
    fields: {
      code: (f) => f.text('code', 'Code', { required: true, max: 10, upper: true }),
      codeSystem: (f) => f.choice('codeSystem', 'Code system', PROCEDURE_SYSTEMS, { required: true }),
      description: (f) => f.text('description', 'Description', { required: true, max: 300 }),
      modalityCode: (f) => f.text('modalityCode', 'Modality', { max: 16, upper: true }),
      bodyPart: plain('bodyPart', 'Body part', 60),
      standardFee: (f) => f.number('standardFee', 'Standard fee', { min: 0, max: 99999999.99, decimals: 2 }),
      durationMinutes: (f) => f.number('durationMinutes', 'Duration', { min: 1, max: 1440 }),
      requiresContrast: (f) => f.bool('requiresContrast', 'Requires contrast', false),
      isActive: (f) => f.bool('isActive', 'Active', true),
    },
    check: checkCode,
  },
  'diagnosis-codes': {
    label: 'diagnosis code',
    fields: {
      code: (f) => f.text('code', 'Code', { required: true, max: 10, upper: true }),
      codeSystem: (f) => f.choice('codeSystem', 'Code system', DIAGNOSIS_SYSTEMS, { required: true }),
      description: (f) => f.text('description', 'Description', { required: true, max: 300 }),
      category: plain('category', 'Category', 100),
      isBillable: (f) => f.bool('isBillable', 'Billable', true),
      isActive: (f) => f.bool('isActive', 'Active', true),
    },
    check: checkCode,
  },
  'insurance-companies': {
    label: 'insurance company',
    fields: {
      name: (f) => f.text('name', 'Company name', { required: true, max: 200 }),
      payerId: (f) => f.text('payerId', 'Payer ID', { max: 20, upper: true, pattern: /^[A-Z0-9-]+$/, patternMessage: 'Use letters, digits and hyphens only.' }),
      payerType: (f) => f.choice('payerType', 'Payer type', PAYER_TYPES, { required: true }),
      phone: phone('phone', 'Phone'),
      fax: phone('fax', 'Fax'),
      email: email('email', 'Claims email'),
      website: (f) => f.text('website', 'Website', { max: 200, pattern: URL, patternMessage: 'Enter a full address starting with http:// or https://.' }),
      addressLine1: plain('addressLine1', 'Address line 1', 200),
      addressLine2: plain('addressLine2', 'Address line 2', 200),
      city: plain('city', 'City', 100),
      stateProvince: plain('stateProvince', 'State / Province', 100),
      postalCode: plain('postalCode', 'Postal code', 20),
      country: plain('country', 'Country', 100),
      contactName: plain('contactName', 'Contact name', 150),
      contactPhone: phone('contactPhone', 'Contact phone'),
      contactEmail: email('contactEmail', 'Contact email'),
      claimFilingDays: (f) => f.number('claimFilingDays', 'Claim filing limit', { min: 1, max: 3650 }),
      requiresPreauthorization: (f) => f.bool('requiresPreauthorization', 'Requires pre-authorization', false),
      notes: (f) => f.text('notes', 'Notes', { max: 1000, multiline: true }),
      isActive: (f) => f.bool('isActive', 'Active', true),
    },
  },
  'order-statuses': {
    label: 'order status',
    fields: {
      code: (f) => f.text('code', 'Code', { required: true, max: 20, upper: true, pattern: LIST_CODE[0], patternMessage: LIST_CODE[1] }),
      name: (f) => f.text('name', 'Name', { required: true, max: 60 }),
      sortOrder: (f) => f.number('sortOrder', 'Display order', { min: 0, max: 9999 }),
      color: (f) => f.choice('color', 'Color', COLORS),
      isFinal: (f) => f.bool('isFinal', 'Final', false),
      isActive: (f) => f.bool('isActive', 'Active', true),
    },
  },
  'order-priorities': {
    label: 'order priority',
    fields: {
      code: (f) => f.text('code', 'Code', { required: true, max: 20, upper: true, pattern: LIST_CODE[0], patternMessage: LIST_CODE[1] }),
      name: (f) => f.text('name', 'Name', { required: true, max: 60 }),
      sortOrder: (f) => f.number('sortOrder', 'Display order', { min: 0, max: 9999 }),
      color: (f) => f.choice('color', 'Color', COLORS),
      isActive: (f) => f.bool('isActive', 'Active', true),
    },
  },
};

// Columns that must hold a value: a blank form field means "use the database default".
const DEFAULTED = { sortOrder: 100, color: 'slate' };

/** The code must match the format of its code system (taking whichever of the two is unchanged from `current`). */
function checkCode(f, current) {
  const system = f.values.codeSystem ?? current?.codeSystem;
  const code = f.values.code ?? current?.code;
  if (!code || !system || f.errors.code || f.errors.codeSystem) return;
  const [pattern, message] = CODE_PATTERNS[system] || [];
  if (pattern && !pattern.test(code)) f.fail(f.has('code') || !current ? 'code' : 'codeSystem', message);
}

async function checkModality(f) {
  const code = f.values.modalityCode;
  if (!code) return;
  const known = new Set((await facilities.listModalities()).map((m) => m.code));
  if (!known.has(code)) f.fail('modalityCode', 'Choose a modality from the list.');
}

function readValues(kind, src, current = null) {
  const rules = RULES[kind];
  const f = reader(src);
  for (const [key, rule] of Object.entries(rules.fields)) if (!current || f.has(key)) rule(f);
  rules.check?.(f, current);
  return f;
}

const sameValue = (a, b) => (a ?? null) === (b ?? null);
const staleError = () =>
  new HttpError(409, 'STALE', 'Someone else changed this entry after you opened it. Close it and open it again to see the latest details.');
const notFound = (kind) => new HttpError(404, 'NOT_FOUND', `This ${RULES[kind].label} was not found.`);

function readVersion(raw) {
  if (typeof raw !== 'string' || !VERSION.test(raw)) {
    throw new HttpError(400, 'BAD_REQUEST', 'The record version is missing. Reload the page and try again.');
  }
  return raw.toLowerCase();
}

function translateSqlError(kind, err) {
  const number = err.number ?? err.originalError?.info?.number;
  const message = String(err.message || '');
  if ((number === 2627 || number === 2601) && message.includes(catalogs.CATALOGS[kind].uniqueIndex)) {
    return kind === 'insurance-companies'
      ? new ConflictError({ name: 'This hospital already has an insurance company with this name.' })
      : new ConflictError({ code: 'This hospital already has this code.' });
  }
  if (number === 547 && /DELETE statement conflicted/i.test(message)) {
    const usedBy = kind === 'insurance-companies' ? 'orders or patient insurance' : 'orders';
    return new HttpError(409, 'IN_USE', `This ${RULES[kind].label} is used by ${usedBy}, so it cannot be deleted. Untick Active instead to stop it being used.`);
  }
  if (number === 547) return new ValidationError(undefined, 'The database rejected one of the values. Check the details and try again.');
  return err;
}

async function requireHospital(hospitalId) {
  if (!(await facilities.getHospital(hospitalId))) throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
}

const list = async (kind, hospitalId) => {
  await requireHospital(hospitalId);
  return catalogs.list(kind, hospitalId);
};

async function get(kind, id) {
  const entry = await catalogs.get(kind, id);
  if (!entry) throw notFound(kind);
  return entry;
}

async function create(kind, hospitalId, body, actor) {
  await requireHospital(hospitalId);
  const f = readValues(kind, asObject(body));
  if (kind === 'procedure-codes') await checkModality(f);
  const values = f.done();
  for (const [k, v] of Object.entries(DEFAULTED)) if (k in values && values[k] === null) values[k] = v;
  try {
    const id = await catalogs.create(kind, hospitalId, values, actor.id);
    return { id, ...values };
  } catch (err) {
    throw translateSqlError(kind, err);
  }
}

/** body: { version, changes } — only the changed fields. */
async function update(kind, id, body, actor) {
  const src = asObject(body);
  const version = readVersion(src.version);
  const current = await get(kind, id);
  if (current.version !== version) throw staleError();
  const f = readValues(kind, asObject(src.changes), current.fields);
  if (kind === 'procedure-codes' && f.has('modalityCode')) await checkModality(f);
  const values = f.done();
  for (const [k, v] of Object.entries(DEFAULTED)) if (k in values && values[k] === null) values[k] = v;
  const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => !sameValue(v, current.fields[k])));
  if (!Object.keys(changed).length) return { unchanged: true, id };
  let newVersion;
  try {
    newVersion = await catalogs.update(kind, id, changed, version, actor.id);
  } catch (err) {
    throw translateSqlError(kind, err);
  }
  if (!newVersion) throw staleError();
  return { id, changedFields: Object.keys(changed) };
}

async function remove(kind, id, rawVersion) {
  const version = readVersion(rawVersion);
  await get(kind, id);
  let removed;
  try {
    removed = await catalogs.remove(kind, id, version);
  } catch (err) {
    throw translateSqlError(kind, err);
  }
  if (!removed) throw staleError();
  return { id };
}

function lookups() {
  return { procedureSystems: PROCEDURE_SYSTEMS, diagnosisSystems: DIAGNOSIS_SYSTEMS, payerTypes: PAYER_TYPES, colors: COLORS };
}

module.exports = { KINDS: Object.keys(RULES), list, get, create, update, remove, lookups };

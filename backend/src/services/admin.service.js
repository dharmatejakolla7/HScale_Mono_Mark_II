'use strict';

const bcrypt = require('bcryptjs');
const directory = require('../repositories/directory.repository');
const { HttpError, ValidationError, ConflictError } = require('../utils/http-errors');
const { passwordProblem } = require('../utils/password-policy');
const users = require('../repositories/user.repository');
const privilegeService = require('./privilege.service');

const access = require('./access');

const { P, BUILT_IN_ADMIN } = privilegeService;
const forbidden = (message) => new HttpError(403, 'FORBIDDEN', message);

// Must match the CHECK constraints in database/scripts/005_user_profile.sql.
const GENDERS = ['Female', 'Male', 'Other', 'Unknown'];
const MARITAL_STATUSES = ['Single', 'Married', 'Divorced', 'Widowed', 'Separated', 'Unknown'];

const USERNAME = /^[A-Z0-9][A-Z0-9._-]{2,49}$/;
const ROLE_CODE = /^[A-Z][A-Z0-9_]{1,29}$/;
const PERSON_NAME = /^[\p{L}\p{M}' .-]+$/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ().-]{3,30}$/;
const DIGITS = /^\d{1,10}$/;
const VERSION = /^[0-9a-f]{16}$/i;

const NAME_MESSAGE = 'Use letters, spaces, apostrophes, dots or hyphens.';

/** NPI check digit: Luhn over the prefix 80840 + the 10 digits (CMS NPI standard). */
function isValidNpi(npi) {
  if (!/^[12]\d{9}$/.test(npi)) return false;
  const digits = `80840${npi}`.split('').map(Number);
  let sum = 0;
  for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
    let d = digits[i];
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}
const PHONE_MESSAGE = 'Use digits, spaces and + ( ) - . only.';

const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

function localToday() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Reads and validates fields from a request body, collecting one message per invalid field. */
function fieldReader(src) {
  const errors = {};
  const values = {};
  const fail = (key, message) => {
    if (!errors[key]) errors[key] = message;
  };

  function text(key, label, opts = {}) {
    const { required = false, max, pattern, patternMessage, upper = false, lower = false, collapse = true } = opts;
    const raw = src[key];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {
      fail(key, `${label} is invalid.`);
      return (values[key] = null);
    }
    let value = (raw ?? '').trim();
    if (collapse) value = value.replace(/\s+/g, ' ');
    if (upper) value = value.toUpperCase();
    if (lower) value = value.toLowerCase();

    if (!value) {
      if (required) fail(key, `${label} is required.`);
      return (values[key] = null);
    }
    if (max && value.length > max) fail(key, `${label} must be ${max} characters or fewer.`);
    else if (pattern && !pattern.test(value)) fail(key, patternMessage || `${label} is invalid.`);
    return (values[key] = value);
  }

  function choice(key, label, options) {
    const value = text(key, label, { max: 40 });
    if (value && !options.includes(value)) fail(key, `Choose a valid ${label.toLowerCase()}.`);
    return value;
  }

  function date(key, label) {
    const value = text(key, label, { max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/, patternMessage: `${label} must be a valid date.` });
    if (!value || errors[key]) return value;
    const [y, m, d] = value.split('-').map(Number);
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.getUTCFullYear() !== y || parsed.getUTCMonth() !== m - 1 || parsed.getUTCDate() !== d) {
      fail(key, `${label} must be a valid date.`);
    } else if (value < '1900-01-01' || value > localToday()) {
      fail(key, `${label} must be between 1900 and today.`);
    }
    return value;
  }

  function bool(key, label, fallback) {
    const raw = src[key];
    if (raw === undefined || raw === null) return (values[key] = fallback);
    if (typeof raw !== 'boolean') {
      fail(key, `${label} is invalid.`);
      return (values[key] = fallback);
    }
    return (values[key] = raw);
  }

  function done() {
    if (Object.keys(errors).length) throw new ValidationError(errors);
    return values;
  }

  return { text, choice, date, bool, fail, values, done };
}

/**
 * Validation rule for every editable user field (keys match directory.USER_COLUMNS, plus roleCode).
 * A new form field needs a rule here and a column in USER_COLUMNS; create and update both pick it up.
 */
const USER_RULES = {
  roleCode: (f) =>
    f.text('roleCode', 'Role', { required: true, max: 30, upper: true, pattern: ROLE_CODE, patternMessage: 'Choose a role.' }),
  isActive: (f) => f.bool('isActive', 'Active', true),
  prefix: (f) => f.text('prefix', 'Prefix', { max: 20, pattern: PERSON_NAME, patternMessage: NAME_MESSAGE }),
  firstName: (f) => f.text('firstName', 'First name', { required: true, max: 100, pattern: PERSON_NAME, patternMessage: NAME_MESSAGE }),
  middleName: (f) => f.text('middleName', 'Middle name', { max: 100, pattern: PERSON_NAME, patternMessage: NAME_MESSAGE }),
  lastName: (f) => f.text('lastName', 'Last name', { required: true, max: 100, pattern: PERSON_NAME, patternMessage: NAME_MESSAGE }),
  suffix: (f) => f.text('suffix', 'Suffix', { max: 20, pattern: PERSON_NAME, patternMessage: NAME_MESSAGE }),
  gender: (f) => f.choice('gender', 'Gender', GENDERS),
  dateOfBirth: (f) => f.date('dateOfBirth', 'Date of birth'),
  maritalStatus: (f) => f.choice('maritalStatus', 'Marital status', MARITAL_STATUSES),
  nationality: (f) => f.text('nationality', 'Nationality', { max: 60 }),
  preferredLanguage: (f) => f.text('preferredLanguage', 'Preferred language', { max: 40 }),
  npi: (f) => {
    f.text('npi', 'NPI', { max: 10, pattern: /^\d{10}$/, patternMessage: 'The NPI is 10 digits.' });
    const npi = f.values.npi;
    if (npi && /^\d{10}$/.test(npi) && !isValidNpi(npi)) f.fail('npi', 'This is not a valid NPI (the check digit does not match).');
  },
  specialty: (f) => f.text('specialty', 'Specialty', { max: 100 }),
  email: (f) => f.text('email', 'Email', { max: 256, lower: true, pattern: EMAIL, patternMessage: 'Enter a valid email address.' }),
  mobilePhone: (f) => f.text('mobilePhone', 'Mobile phone', { max: 30, pattern: PHONE, patternMessage: PHONE_MESSAGE }),
  workPhone: (f) => f.text('workPhone', 'Work phone', { max: 30, pattern: PHONE, patternMessage: PHONE_MESSAGE }),
  workPhoneExt: (f) => f.text('workPhoneExt', 'Extension', { max: 10, pattern: DIGITS, patternMessage: 'Use digits only.' }),
  emergencyContactName: (f) => f.text('emergencyContactName', 'Emergency contact name', { max: 150 }),
  emergencyContactRelationship: (f) => f.text('emergencyContactRelationship', 'Relationship', { max: 50 }),
  emergencyContactPhone: (f) =>
    f.text('emergencyContactPhone', 'Emergency contact phone', { max: 30, pattern: PHONE, patternMessage: PHONE_MESSAGE }),
  addressLine1: (f) => f.text('addressLine1', 'Address line 1', { max: 200 }),
  addressLine2: (f) => f.text('addressLine2', 'Address line 2', { max: 200 }),
  city: (f) => f.text('city', 'City', { max: 100 }),
  stateProvince: (f) => f.text('stateProvince', 'State / Province', { max: 100 }),
  postalCode: (f) => f.text('postalCode', 'Postal code', { max: 20 }),
  country: (f) => f.text('country', 'Country', { max: 100 }),
};

const ROLE_RULES = {
  name: (f) => f.text('name', 'Role name', { required: true, max: 100 }),
  description: (f) => f.text('description', 'Description', { max: 400, collapse: false }),
};

/** Runs the rules for every field (create) or only the fields present in src (update). */
function applyRules(f, rules, src, partial) {
  for (const [key, rule] of Object.entries(rules)) {
    if (!partial || Object.prototype.hasOwnProperty.call(src, key)) rule(f);
  }
}

/**
 * Validates a hospital membership list: [{ hospitalId, roleCode }, ...], at least one, each hospital once.
 * Returns the normalised list sorted by hospital, or records an error on the 'memberships' field.
 */
async function readMemberships(f, raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    f.fail('memberships', 'Add the user to at least one hospital.');
    return null;
  }
  if (raw.length > 200) {
    f.fail('memberships', 'Too many hospitals in one request.');
    return null;
  }
  const hospitals = await directory.listHospitals();
  const hospitalIds = new Set(hospitals.map((h) => h.id));
  const requested = raw.map((item) => Number(item?.hospitalId)).filter((id) => hospitalIds.has(id));
  const rolesAt = await directory.rolesByHospital(requested.length ? requested : [0]);
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    const hospitalId = Number(item?.hospitalId);
    const roleCode = typeof item?.roleCode === 'string' ? item.roleCode.trim().toUpperCase() : '';
    if (!Number.isInteger(hospitalId) || !hospitalIds.has(hospitalId)) {
      f.fail('memberships', 'One of the hospitals no longer exists. Reload and try again.');
      return null;
    }
    if (!roleCode) {
      f.fail('memberships', 'Choose a role for every hospital.');
      return null;
    }
    if (!(rolesAt[hospitalId] || []).some((r) => r.code === roleCode)) {
      f.fail('memberships', 'One of the chosen roles is not a role of that hospital. Choose another.');
      return null;
    }
    if (seen.has(hospitalId)) {
      f.fail('memberships', 'Each hospital can be listed only once.');
      return null;
    }
    seen.add(hospitalId);
    list.push({ hospitalId, roleCode });
  }
  return list.sort((a, b) => a.hospitalId - b.hospitalId);
}

const membershipKey = (list) => JSON.stringify(list.map((m) => [m.hospitalId, m.roleCode]).sort((a, b) => a[0] - b[0]));

/** Rules that span fields, checked against the record as it will be after the change. */
function checkUserCrossRules(f, current = {}) {
  const merged = { ...current, ...f.values };
  if (merged.workPhoneExt && !merged.workPhone) {
    if ('workPhoneExt' in f.values) f.fail('workPhoneExt', 'Enter the work phone for this extension.');
    else f.fail('workPhone', 'A work phone is needed while an extension is set.');
  }
}

/** Only the fields whose validated value differs from the stored value. */
function diff(values, current) {
  const changed = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== (current[key] ?? null)) changed[key] = value;
  }
  return changed;
}

const staleError = () =>
  new HttpError(
    409,
    'STALE',
    'Someone else changed this record after you opened it. Close it and open it again to see the latest details.'
  );

function readVersion(src) {
  if (typeof src.version !== 'string' || !VERSION.test(src.version)) {
    throw new HttpError(400, 'BAD_REQUEST', 'The record version is missing. Reload the page and try again.');
  }
  return src.version.toLowerCase();
}

/** Turns unique-key and constraint violations from SQL Server into messages for the form. */
function translateSqlError(err) {
  const number = err.number ?? err.originalError?.info?.number;
  const message = String(err.message || '');
  if (number === 2627 || number === 2601) {
    if (message.includes('UQ_Users_Username')) return new ConflictError({ username: 'This username is already taken.' });
    if (message.includes('UX_Users_Email')) return new ConflictError({ email: 'Another user already has this email address.' });
    if (message.includes('UX_Users_NPI')) return new ConflictError({ npi: 'Another user already has this NPI.' });
    if (message.includes('UX_Roles_Hospital_Code')) return new ConflictError({ code: 'This hospital already has a role with this code.' });
    if (message.includes('UX_Roles_Hospital_Name')) return new ConflictError({ name: 'This hospital already has a role with this name.' });
  }
  if (number === 515 && message.includes('RoleId')) {
    return new ValidationError({ roleCode: 'This role no longer exists. Choose another.' });
  }
  if (number === 50001 || (number === 547 && message.includes('UserHospitals'))) {
    return new ValidationError({ memberships: 'A hospital or role in the list was removed meanwhile. Reload and try again.' });
  }
  if (number === 547) return new ValidationError(undefined, 'The database rejected one of the values. Check the details and try again.');
  return err;
}

const buildDisplayName = (v, fallback) => [v.prefix, v.firstName, v.lastName].filter(Boolean).join(' ').slice(0, 100) || fallback;
const userSummary = (u) => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role });

/* ---------- Users ---------- */

async function getUser(id) {
  const user = await directory.getUserForEdit(id);
  if (!user) throw new HttpError(404, 'NOT_FOUND', 'User not found.');
  return user;
}

async function createUser(body, actor) {
  const src = asObject(body);
  const f = fieldReader(src);

  const username = f.text('username', 'Username', {
    required: true,
    max: 50,
    upper: true,
    pattern: USERNAME,
    patternMessage: 'Use 3–50 letters, digits, dots, hyphens or underscores, starting with a letter or digit.',
  });
  if (username?.startsWith('DEMO.')) f.fail('username', 'Usernames starting with DEMO. are reserved for sample data.');

  const password = src.password;
  if (typeof password !== 'string' || !password) f.fail('password', 'Temporary password is required.');
  else {
    const problem = passwordProblem(password, username);
    if (problem) f.fail('password', problem);
  }

  applyRules(f, USER_RULES, src, false);
  checkUserCrossRules(f);
  const memberships = await readMemberships(f, src.memberships);
  const makeSystemAdmin = src.isSystemAdmin === true;
  const data = f.done();
  delete data.isSystemAdmin;
  if (makeSystemAdmin && !actor.access.systemAdmin) throw forbidden('Only a system administrator can create a system administrator.');
  await privilegeService.ensureCanChangeMemberships(actor, { id: null, memberships: [] }, [], memberships);

  if (!(await directory.roleExists(data.roleCode))) {
    throw new ValidationError({ roleCode: 'This role no longer exists. Choose another.' });
  }

  let userId;
  try {
    userId = await directory.createUser(
      { ...data, memberships, displayName: buildDisplayName(data, username), passwordHash: await bcrypt.hash(password, 12) },
      actor.id
    );
  } catch (err) {
    throw translateSqlError(err);
  }
  if (!userId) throw new ValidationError({ roleCode: 'This role no longer exists. Choose another.' });
  if (makeSystemAdmin) await privilegeService.changeSystemAdmin(await getUser(userId), true, actor);
  return userSummary(await getUser(userId));
}

/** body: { version, changes: { <field>: <value>, ... } } with only the fields the user changed. */
async function updateUser(id, body, actor) {
  const src = asObject(body);
  const version = readVersion(src);
  const changes = asObject(src.changes);

  const current = await getUser(id);
  privilegeService.ensureCanView(actor, current);
  privilegeService.ensureNotProtected(actor, current);
  if (current.version !== version) throw staleError();
  const perms = privilegeService.permissionsFor(actor, current);

  const systemAdminChange = Object.prototype.hasOwnProperty.call(changes, 'isSystemAdmin') ? changes.isSystemAdmin === true : undefined;
  delete changes.isSystemAdmin;

  const f = fieldReader(changes);
  applyRules(f, USER_RULES, changes, true);
  checkUserCrossRules(f, current.fields);
  const hasMemberships = Object.prototype.hasOwnProperty.call(changes, 'memberships');
  let memberships = hasMemberships ? await readMemberships(f, changes.memberships) : undefined;
  if (memberships) {
    // The editor only sees (and sends) rows at hospitals they can view; keep the others exactly as they are.
    const visible = (m) => actor.access.systemAdmin || access.can(actor.access, P.USERS_ACCESS, m.hospitalId);
    if (memberships.some((m) => !visible(m))) {
      f.fail('memberships', 'You cannot add users to a hospital you do not have access to.');
    }
    const hidden = current.memberships.filter((m) => !visible(m)).map((m) => ({ hospitalId: m.hospitalId, roleCode: m.roleCode }));
    memberships = [...memberships.filter(visible), ...hidden].sort((a, b) => a.hospitalId - b.hospitalId);
  }
  const values = f.done();
  delete values.memberships;
  const changed = diff(values, current.fields);
  const membershipsChanged = hasMemberships && membershipKey(memberships) !== membershipKey(current.memberships);
  const adminFlagChanged = systemAdminChange !== undefined && systemAdminChange !== Boolean(current.fields.isSystemAdmin);
  if (!Object.keys(changed).length && !membershipsChanged && !adminFlagChanged) return { unchanged: true, user: userSummary(current) };

  // Profile fields belong to the person, who may work at several hospitals: editing them needs the
  // privilege at every one. Hospital rows only need it at the hospitals that change.
  if (Object.keys(changed).length && !perms.editProfile) {
    throw forbidden('You can change this user\'s profile only if you can edit users at every hospital they belong to.');
  }
  if (membershipsChanged) {
    if (current.fields.isSystemAdmin) {
      const all = (await directory.listHospitals()).length;
      if (memberships.length < all) throw new ValidationError({ memberships: 'A system administrator belongs to every hospital.' });
    }
    await privilegeService.ensureCanChangeMemberships(actor, current, current.memberships, memberships);
  }
  if ('roleCode' in changed && !(await directory.roleExists(changed.roleCode))) {
    throw new ValidationError({ roleCode: 'This role no longer exists. Choose another.' });
  }
  if (changed.isActive === false && current.fields.isSystemAdmin) {
    if (id === actor.id) throw new ValidationError({ isActive: 'You cannot deactivate your own account.' });
    if ((await privilegeService.countActiveSystemAdmins(id)) === 0) {
      throw new ValidationError({ isActive: 'HScale must keep at least one active system administrator.' });
    }
  }
  if (changed.isActive === false && id === actor.id) throw new ValidationError({ isActive: 'You cannot deactivate your own account.' });
  if (adminFlagChanged) await privilegeService.changeSystemAdmin(current, systemAdminChange, actor);
  if (!Object.keys(changed).length && !membershipsChanged) {
    return { user: userSummary(await getUser(id)), changedFields: ['isSystemAdmin'] };
  }

  const nameChanged = ['prefix', 'firstName', 'lastName'].some((k) => k in changed);
  const displayName = nameChanged ? buildDisplayName({ ...current.fields, ...changed }, current.username) : undefined;

  let newVersion;
  try {
    newVersion = await directory.updateUser(id, changed, displayName, version, actor.id, membershipsChanged ? memberships : undefined);
  } catch (err) {
    throw translateSqlError(err);
  }
  if (!newVersion) throw staleError();
  if (membershipsChanged) await privilegeService.pruneUserPrivileges(id);
  const changedFields = [...Object.keys(changed), ...(membershipsChanged ? ['memberships'] : []), ...(adminFlagChanged ? ['isSystemAdmin'] : [])];
  return { user: userSummary(await getUser(id)), changedFields };
}

/* ---------- Roles ---------- */

/**
 * Default roles (hospitalId null) are templates for every new hospital: only a system administrator changes them.
 * A hospital's own roles are changed by system administrators and by whoever can edit users there.
 */
const canManageRoles = (actor, hospitalId) =>
  actor.access.systemAdmin || (hospitalId !== null && access.can(actor.access, P.USERS_EDIT, hospitalId));

function ensureCanManageRoles(actor, hospitalId) {
  if (!canManageRoles(actor, hospitalId)) {
    throw forbidden(hospitalId === null ? 'Only a system administrator can change the default roles.' : 'You cannot change this hospital\'s roles.');
  }
}

async function getRole(id) {
  const role = await directory.getRoleForEdit(id);
  if (!role) throw new HttpError(404, 'NOT_FOUND', 'Role not found.');
  return role;
}

/**
 * body: { hospitalId?, code, name, description, privileges }. With hospitalId the role belongs to that hospital only;
 * without, it is a default role that hospitals created from now on start with.
 */
async function createRole(body, actor) {
  const src = asObject(body);
  const hospitalId = src.hospitalId === undefined || src.hospitalId === null || src.hospitalId === '' ? null : Number(src.hospitalId);
  if (hospitalId !== null && (!Number.isInteger(hospitalId) || hospitalId < 1)) throw new ValidationError({ hospitalId: 'Choose a hospital.' });
  ensureCanManageRoles(actor, hospitalId);
  if (hospitalId !== null && !(await directory.listHospitals([hospitalId])).length) throw new HttpError(404, 'NOT_FOUND', 'Hospital not found.');
  const f = fieldReader(src);
  f.text('code', 'Role code', {
    required: true,
    max: 30,
    upper: true,
    pattern: ROLE_CODE,
    patternMessage: 'Use 2–30 letters, digits or underscores, starting with a letter.',
  });
  applyRules(f, ROLE_RULES, src, false);
  const data = f.done();
  const rolePrivileges = await privilegeService.prepareRolePrivileges({ id: null, code: data.code, hospitalId }, src.privileges ?? [], actor);
  let id;
  try {
    id = await directory.createRole(data, hospitalId, actor.id);
  } catch (err) {
    throw translateSqlError(err);
  }
  if (rolePrivileges) await privilegeService.setRolePrivilegeRows(id, rolePrivileges, actor.id);
  return { id, hospitalId, code: data.code, name: data.name, description: data.description };
}

/** body: { version, changes: { name?, description? } }. The role code cannot be changed. */
async function updateRole(id, body, actor) {
  const src = asObject(body);
  const version = readVersion(src);
  const changes = asObject(src.changes);

  const current = await getRole(id);
  ensureCanManageRoles(actor, current.hospitalId);
  if (current.version !== version) throw staleError();

  const f = fieldReader(changes);
  applyRules(f, ROLE_RULES, changes, true);
  const changed = diff(f.done(), current.fields);
  const rolePrivileges = Object.prototype.hasOwnProperty.call(changes, 'privileges')
    ? await privilegeService.prepareRolePrivileges(current, changes.privileges, actor)
    : null;
  const summary = (r) => ({ id: r.id, code: r.code, name: r.fields.name, description: r.fields.description });
  if (!Object.keys(changed).length && !rolePrivileges) return { unchanged: true, role: summary(current) };

  // Name/description and privileges are stored separately; the role row's version covers both.
  let newVersion;
  try {
    newVersion = await directory.updateRole(id, changed, version, actor.id);
  } catch (err) {
    throw translateSqlError(err);
  }
  if (!newVersion) throw staleError();
  if (rolePrivileges) await privilegeService.setRolePrivilegeRows(id, rolePrivileges, actor.id);
  const changedFields = [...Object.keys(changed), ...(rolePrivileges ? ['privileges'] : [])];
  return { role: summary(await getRole(id)), changedFields };
}

/* ---------- Delete ---------- */

const notAllowed = (message) => new HttpError(409, 'NOT_ALLOWED', message);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const USER_DELETE_MESSAGES = {
  SELF: 'You cannot delete your own account.',
  BUILT_IN: 'HSCALEADMIN is the built-in administrator account and cannot be deleted.',
  LAST_ADMIN: 'HScale must keep at least one active system administrator.',
};
const PROTECTED_ROLE_MESSAGE = 'The System Administrator role is required by HScale and cannot be deleted.';
const roleInUseMessage = (n) =>
  `${plural(n, 'user')} ${n === 1 ? 'has' : 'have'} this role. Move them to another role before deleting it.`;

/** Why this user cannot be deleted by actor, or null. The delete procedure enforces the same rules. */
async function userDeleteBlock(user, actor) {
  if (user.id === actor.id) return USER_DELETE_MESSAGES.SELF;
  if (user.username === BUILT_IN_ADMIN) return USER_DELETE_MESSAGES.BUILT_IN;
  if (user.fields.isSystemAdmin && user.fields.isActive && (await privilegeService.countActiveSystemAdmins(user.id)) === 0) {
    return USER_DELETE_MESSAGES.LAST_ADMIN;
  }
  return null;
}

function roleDeleteBlock(role) {
  if (role.code === 'ADMIN') return PROTECTED_ROLE_MESSAGE;
  if (role.meta.userCount > 0) return roleInUseMessage(role.meta.userCount);
  return null;
}

async function getUserForEditor(id, actor) {
  const user = await getUser(id);
  privilegeService.ensureCanView(actor, user);
  const perms = privilegeService.permissionsFor(actor, user);
  const reason = perms.delete
    ? await userDeleteBlock(user, actor)
    : user.id === actor.id
      ? USER_DELETE_MESSAGES.SELF
      : 'You can delete this user only if you can delete users at every hospital they belong to.';

  // Rows at hospitals the editor cannot see are hidden; they are kept unchanged when saving.
  const visible = user.memberships.filter((m) => actor.access.systemAdmin || access.can(actor.access, P.USERS_ACCESS, m.hospitalId));
  return {
    ...user,
    memberships: visible,
    hiddenMembershipCount: user.memberships.length - visible.length,
    permissions: { ...perms, delete: !reason },
    canDelete: { allowed: !reason, reason },
  };
}

/** A hospital's role needs "Can access users" there to view; a default role is visible to anyone who can see users. */
async function getRoleForEditor(id, actor) {
  const role = await getRole(id);
  if (role.hospitalId !== null && !access.can(actor.access, P.USERS_ACCESS, role.hospitalId)) throw new HttpError(404, 'NOT_FOUND', 'Role not found.');
  const canEdit = canManageRoles(actor, role.hospitalId);
  const reason = canEdit ? roleDeleteBlock(role) : 'You cannot change this hospital\'s roles.';
  return {
    ...role,
    fields: { ...role.fields, privileges: privilegeService.visibleTo(actor, await privilegeService.getRolePrivileges(id)) },
    canEdit,
    canEditPrivileges: canEdit && privilegeService.canEditRolePrivileges(actor, role.hospitalId),
    canDelete: { allowed: !reason, reason },
  };
}

/** query: { version } — the version the editor loaded, so a record changed since then is not deleted. */
async function deleteUser(id, query, actor) {
  const version = readVersion(asObject(query));
  const user = await getUser(id);
  privilegeService.ensureCanView(actor, user);
  if (user.username === BUILT_IN_ADMIN) throw notAllowed(USER_DELETE_MESSAGES.BUILT_IN);
  if (!privilegeService.permissionsFor(actor, user).delete && id !== actor.id) {
    throw forbidden('You can delete this user only if you can delete users at every hospital they belong to.');
  }
  const { result, username } = await directory.deleteUser(id, version, actor.id);
  if (result === 'OK') return { id, username };
  if (result === 'NOT_FOUND') throw new HttpError(404, 'NOT_FOUND', 'This user no longer exists.');
  if (result === 'STALE') throw staleError();
  throw notAllowed(USER_DELETE_MESSAGES[result] || 'This user cannot be deleted.');
}

async function deleteRole(id, query, actor) {
  const version = readVersion(asObject(query));
  ensureCanManageRoles(actor, (await getRole(id)).hospitalId);
  let outcome;
  try {
    outcome = await directory.deleteRole(id, version);
  } catch (err) {
    // A user was given this role at the same moment; the foreign key stops the delete.
    if ((err.number ?? err.originalError?.info?.number) === 547) throw notAllowed('Users have this role. Move them to another role before deleting it.');
    throw err;
  }
  const { result, code, name, userCount } = outcome;
  if (result === 'OK') return { id, code, name };
  if (result === 'NOT_FOUND') throw new HttpError(404, 'NOT_FOUND', 'This role no longer exists.');
  if (result === 'STALE') throw staleError();
  if (result === 'PROTECTED') throw notAllowed(PROTECTED_ROLE_MESSAGE);
  throw notAllowed(roleInUseMessage(userCount));
}

/**
 * Administrator sets a new temporary password for another user. The user must change it at next sign-in,
 * the account is unlocked, and every existing session of that user is signed out.
 */
async function resetPassword(id, body, actor) {
  const user = await getUser(id);
  privilegeService.ensureCanView(actor, user);
  if (id === actor.id) {
    throw new ValidationError({ password: 'Use Change password in your account menu to change your own password.' });
  }
  privilegeService.ensureNotProtected(actor, user);
  if (!privilegeService.permissionsFor(actor, user).resetPassword) {
    throw forbidden('You can reset this password only if you can reset passwords at every hospital this user belongs to.');
  }
  const password = asObject(body).password;
  const problem = passwordProblem(password, user.username);
  if (problem) throw new ValidationError({ password: problem });

  const changedAt = await users.setPassword(id, await bcrypt.hash(password, 12), true, actor.id);
  if (!changedAt) throw new HttpError(404, 'NOT_FOUND', 'User not found.');
  return { id, username: user.username, displayName: user.displayName };
}

module.exports = {
  resetPassword,
  getUser,
  getUserForEditor,
  createUser,
  updateUser,
  deleteUser,
  getRole,
  getRoleForEditor,
  createRole,
  updateRole,
  deleteRole,
};

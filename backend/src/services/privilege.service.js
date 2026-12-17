'use strict';

const privileges = require('../repositories/privilege.repository');
const directory = require('../repositories/directory.repository');
const access = require('./access');
const { HttpError, ValidationError } = require('../utils/http-errors');

/** Privilege codes used by the application. They match dbo.Privileges (014_privileges.sql). */
const P = Object.freeze({
  PATIENTS_ACCESS: 'PATIENTS_ACCESS',
  PATIENTS_EDIT: 'PATIENTS_EDIT',
  PATIENTS_DELETE: 'PATIENTS_DELETE',
  PATIENTS_AUDIT: 'PATIENTS_AUDIT',
  USERS_ACCESS: 'USERS_ACCESS',
  USERS_EDIT: 'USERS_EDIT',
  PRIVILEGES_EDIT: 'PRIVILEGES_EDIT',
  USERS_DELETE: 'USERS_DELETE',
  USERS_RESET_PASSWORD: 'USERS_RESET_PASSWORD',
  HOSPITALS_ADD: 'HOSPITALS_ADD',
  IMAGING_FACILITIES_ADD: 'IMAGING_FACILITIES_ADD',
  PROCEDURE_CODES_VIEW: 'PROCEDURE_CODES_VIEW',
  PROCEDURE_CODES_EDIT: 'PROCEDURE_CODES_EDIT',
  DIAGNOSIS_CODES_VIEW: 'DIAGNOSIS_CODES_VIEW',
  DIAGNOSIS_CODES_EDIT: 'DIAGNOSIS_CODES_EDIT',
  INSURANCE_VIEW: 'INSURANCE_VIEW',
  INSURANCE_EDIT: 'INSURANCE_EDIT',
  ORDER_LISTS_EDIT: 'ORDER_LISTS_EDIT',
  ORDERS_ACCESS: 'ORDERS_ACCESS',
  ORDERS_ADD: 'ORDERS_ADD',
  ORDERS_EDIT: 'ORDERS_EDIT',
  ORDERS_DELETE: 'ORDERS_DELETE',
  ORDER_RESULTS_VIEW: 'ORDER_RESULTS_VIEW',
  ORDERS_AUDIT: 'ORDERS_AUDIT',
  ORDER_DOCUMENTS_VIEW: 'ORDER_DOCUMENTS_VIEW',
  ORDER_DOCUMENTS_ADD: 'ORDER_DOCUMENTS_ADD',
  ORDER_DOCUMENTS_DELETE: 'ORDER_DOCUMENTS_DELETE',
  DOCUMENTS_VIEW: 'DOCUMENTS_VIEW',
  DOCUMENTS_ADD: 'DOCUMENTS_ADD',
  DOCUMENTS_DELETE: 'DOCUMENTS_DELETE',
  SETTINGS_ACCESS: 'SETTINGS_ACCESS',
  SETTINGS_EDIT: 'SETTINGS_EDIT',
});

/**
 * Privileges only a system administrator can see, give or take away. Everyone else never receives them in a
 * privilege list, and cannot add them to a role or a user (the ones already there are left as they are).
 */
const SYSTEM_ONLY = Object.freeze([P.SETTINGS_ACCESS, P.SETTINGS_EDIT]);
const isSystemOnly = (code) => SYSTEM_ONLY.includes(code);
const SYSTEM_ONLY_MESSAGE = 'Only HSCALEADMIN or another system administrator can give the system settings privileges.';
const isSysAdmin = (actor) => Boolean(actor?.access?.systemAdmin);
/** Drops the system-only codes unless the actor is a system administrator. */
const visibleTo = (actor, list, code = (x) => x) => (isSysAdmin(actor) ? list : list.filter((x) => !isSystemOnly(code(x))));

const CODE = /^[A-Z_]{1,40}$/;
const BUILT_IN_ADMIN = 'HSCALEADMIN';
const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const sorted = (list) => [...list].sort();
const sameSet = (a, b) => a.length === b.length && sorted(a).every((x, i) => x === sorted(b)[i]);
const forbidden = (message) => new HttpError(403, 'FORBIDDEN', message);

async function readCodes(raw, field = 'privileges') {
  if (!Array.isArray(raw) || raw.some((c) => typeof c !== 'string' || !CODE.test(c))) {
    throw new ValidationError({ [field]: 'Choose the privileges from the list.' });
  }
  const known = new Set((await privileges.listPrivileges()).map((p) => p.code));
  const codes = [...new Set(raw)];
  const unknown = codes.filter((c) => !known.has(c));
  if (unknown.length) throw new ValidationError({ [field]: `Unknown privilege: ${unknown.join(', ')}.` });
  return sorted(codes);
}

/** The privilege catalog as `actor` may see it. */
async function listVisiblePrivileges(actor) {
  return visibleTo(actor, await privileges.listPrivileges(), (p) => p.code);
}

async function privilegeNames(codes) {
  const names = new Map((await privileges.listPrivileges()).map((p) => [p.code, p.name]));
  return codes.map((c) => names.get(c) || c).join(', ');
}

/* ---------- What an editor may do to a user ---------- */

/** Ids of the hospitals a user belongs to. */
const hospitalIdsOf = (user) => user.memberships.map((m) => m.hospitalId);

const BUILT_IN_MESSAGE = 'HSCALEADMIN is the built-in administrator account. Only HSCALEADMIN can change it.';

/** True when `user` is HSCALEADMIN and `actor` is someone else: they may view the account but never change it. */
const isProtected = (actor, user) => user.username === BUILT_IN_ADMIN && actor.id !== user.id;

/**
 * The actions `actor` may take on `user`. Changes to the person's account apply at every hospital they belong to,
 * so they need the privilege at all of them; membership at hospital H needs "Can edit users" at H, and extra
 * privileges at H need "Can edit privileges" at H.
 */
function permissionsFor(actor, user) {
  const a = actor.access;
  const ids = hospitalIdsOf(user);
  const self = actor.id === user.id;
  const view = a.systemAdmin || ids.some((id) => access.can(a, P.USERS_ACCESS, id));
  if (isProtected(actor, user)) {
    return { view, editProfile: false, resetPassword: false, delete: false, manageHospitals: [], editPrivilegesAt: [], setSystemAdmin: false, builtIn: true };
  }
  return {
    view,
    editProfile: access.canAtAll(a, P.USERS_EDIT, ids),
    resetPassword: !self && access.canAtAll(a, P.USERS_RESET_PASSWORD, ids),
    delete: !self && access.canAtAll(a, P.USERS_DELETE, ids),
    // Your own hospitals and extra privileges are changed by someone else, so you cannot lock yourself out.
    manageHospitals: self && !a.systemAdmin ? [] : access.hospitalsWith(a, P.USERS_EDIT),
    editPrivilegesAt: self && !a.systemAdmin ? [] : access.hospitalsWith(a, P.PRIVILEGES_EDIT),
    setSystemAdmin: a.systemAdmin && !self && user.username !== BUILT_IN_ADMIN,
    builtIn: user.username === BUILT_IN_ADMIN,
  };
}

/** Refuses any change to HSCALEADMIN by another user. */
function ensureNotProtected(actor, user) {
  if (isProtected(actor, user)) throw forbidden(BUILT_IN_MESSAGE);
}

function ensureCanView(actor, user) {
  if (!permissionsFor(actor, user).view) throw new HttpError(404, 'NOT_FOUND', 'User not found.');
}

/**
 * A role may be given at hospital H only by someone who can edit users at H and holds every privilege the role
 * brings at H — nobody can hand out more than they have there.
 */
async function ensureCanAssignRoleAt(actor, roleCode, hospitalId, hospitalName, field = 'memberships') {
  const a = actor.access;
  if (a.systemAdmin) return;
  if (!access.can(a, P.USERS_EDIT, hospitalId)) {
    throw new ValidationError({ [field]: `You cannot change user access at ${hospitalName}.` });
  }
  const role = (await directory.listRoles({ hospitalId })).find((r) => r.code === roleCode);
  if (!role) return;
  const roleCodes = await privileges.getRolePrivileges(role.id);
  if (roleCodes.some(isSystemOnly)) {
    throw new ValidationError({ [field]: `The ${role.name} role includes system settings privileges. ${SYSTEM_ONLY_MESSAGE}` });
  }
  const missing = roleCodes.filter((c) => !access.can(a, c, hospitalId));
  if (missing.length) {
    throw new ValidationError({
      [field]: `You cannot give the ${role.name} role at ${hospitalName}: it has privileges you do not have there (${await privilegeNames(missing)}).`,
    });
  }
}

/**
 * Checks a change to a user's hospital list. Rows at hospitals the editor cannot manage must stay exactly as
 * they were; added or re-roled rows must be ones the editor may assign.
 */
async function ensureCanChangeMemberships(actor, user, before, after) {
  const perms = permissionsFor(actor, user);
  const manageable = new Set(perms.manageHospitals);
  const names = new Map((await directory.listHospitals()).map((h) => [h.id, h.name]));
  const key = (m) => `${m.hospitalId}:${m.roleCode}`;
  const beforeKeys = new Set(before.map(key));
  const afterKeys = new Set(after.map(key));

  for (const m of [...before, ...after]) {
    const changed = beforeKeys.has(key(m)) !== afterKeys.has(key(m));
    if (changed && !actor.access.systemAdmin && !manageable.has(m.hospitalId)) {
      const reason =
        actor.id === user.id ? 'Your own hospitals and roles must be changed by another administrator.' : `You cannot change user access at ${names.get(m.hospitalId) || 'that hospital'}.`;
      throw new ValidationError({ memberships: reason });
    }
  }
  for (const m of after.filter((x) => !beforeKeys.has(key(x)))) {
    await ensureCanAssignRoleAt(actor, m.roleCode, m.hospitalId, names.get(m.hospitalId) || 'that hospital');
  }
}

/* ---------- Roles (system-wide) ---------- */

const getRolePrivileges = (roleId) => privileges.getRolePrivileges(roleId);

/** True when the actor may change which privileges this role has (default roles: system administrators only). */
const canEditRolePrivileges = (actor, hospitalId) =>
  actor.access.systemAdmin || (hospitalId !== null && hospitalId !== undefined && access.can(actor.access, P.PRIVILEGES_EDIT, hospitalId));

/**
 * Validates a role's privilege list. Returns the codes to store, or null when unchanged. Changing it needs
 * "Can edit privileges" at the role's hospital; someone who is not a system administrator can only put
 * privileges into a hospital's role that they hold at that hospital.
 */
async function prepareRolePrivileges(role, raw, actor) {
  let codes = await readCodes(raw);
  const before = role.id ? await privileges.getRolePrivileges(role.id) : [];
  if (actor && !isSysAdmin(actor)) {
    if (codes.some((c) => isSystemOnly(c) && !before.includes(c))) throw forbidden(SYSTEM_ONLY_MESSAGE);
    // The editor never saw the system-only privileges this role has, so they are kept as they are.
    codes = sorted([...codes.filter((c) => !isSystemOnly(c)), ...before.filter(isSystemOnly)]);
  }
  if (sameSet(codes, before)) return null;
  if (role.code === 'ADMIN') throw new ValidationError({ privileges: 'The System Administrator role always has every privilege.' });
  if (actor && !canEditRolePrivileges(actor, role.hospitalId)) {
    throw forbidden('Changing a role\'s privileges needs the "Can edit privileges" privilege at this hospital.');
  }
  if (actor && !actor.access.systemAdmin) {
    const added = codes.filter((c) => !before.includes(c));
    const missing = added.filter((c) => role.hospitalId === null || role.hospitalId === undefined || !access.can(actor.access, c, role.hospitalId));
    if (missing.length) {
      throw new ValidationError({ privileges: `You cannot give a role privileges you do not have at this hospital: ${await privilegeNames(missing)}.` });
    }
  }
  return codes;
}

/* ---------- Extra privileges (per hospital) ---------- */

async function loadUserPrivileges(userId, actor) {
  const user = await directory.getUserForEdit(userId);
  if (!user) throw new HttpError(404, 'NOT_FOUND', 'User not found.');
  ensureCanView(actor, user);
  const a = actor.access;
  const sources = await privileges.getUserPrivilegeSources(userId);
  const perms = permissionsFor(actor, user);
  const manageable = new Set(perms.editPrivilegesAt);

  const hospitals = user.memberships
    .filter((m) => a.systemAdmin || access.can(a, P.USERS_ACCESS, m.hospitalId))
    .map((m) => {
      const here = sources[m.hospitalId] || {};
      const extra = sorted(Object.entries(here).filter(([, list]) => list.some((s) => s.type === 'user')).map(([code]) => code));
      return {
        hospitalId: m.hospitalId,
        hospitalName: m.hospitalName,
        roleCode: m.roleCode,
        roleName: m.roleName,
        sources: here,
        extra,
        canEdit: !user.fields.isSystemAdmin && manageable.has(m.hospitalId),
        // Privileges the editor may hand out here: only ones they hold at this hospital.
        grantable: a.systemAdmin ? null : access.privilegesAt(a, m.hospitalId),
      };
    });

  return {
    user: { id: user.id, username: user.username, displayName: user.displayName, isSystemAdmin: user.fields.isSystemAdmin },
    hospitals,
  };
}

/** What the editor sees: the system-only privileges are left out unless they are a system administrator. */
async function getUserPrivileges(userId, actor) {
  const full = await loadUserPrivileges(userId, actor);
  if (isSysAdmin(actor)) return full;
  return {
    ...full,
    hospitals: full.hospitals.map((h) => ({
      ...h,
      sources: Object.fromEntries(Object.entries(h.sources).filter(([code]) => !isSystemOnly(code))),
      extra: h.extra.filter((c) => !isSystemOnly(c)),
      grantable: h.grantable && h.grantable.filter((c) => !isSystemOnly(c)),
    })),
  };
}

/** body: { hospitalId, privileges: [...] } — the user's extra privileges at that one hospital. */
async function setUserPrivileges(userId, body, actor) {
  const src = asObject(body);
  const current = await loadUserPrivileges(userId, actor);
  const hospitalId = Number(src.hospitalId);
  const at = current.hospitals.find((h) => h.hospitalId === hospitalId);
  if (!at) throw new ValidationError({ privileges: 'The user does not belong to that hospital.' });
  if (current.user.isSystemAdmin) throw new ValidationError({ privileges: 'A system administrator already has every privilege in every hospital.' });
  if (!at.canEdit) {
    const user = { id: userId, username: current.user.username };
    if (isProtected(actor, user)) throw forbidden(BUILT_IN_MESSAGE);
    throw forbidden(
      actor.id === userId
        ? 'Your own privileges must be changed by another administrator.'
        : `Changing privileges at ${at.hospitalName} needs the "Can edit privileges" privilege there.`
    );
  }

  let codes = await readCodes(src.privileges);
  if (!isSysAdmin(actor)) {
    if (codes.some((c) => isSystemOnly(c) && !at.extra.includes(c))) throw forbidden(SYSTEM_ONLY_MESSAGE);
    // Not shown to this editor, so the user keeps them.
    codes = sorted([...codes.filter((c) => !isSystemOnly(c)), ...at.extra.filter(isSystemOnly)]);
  }
  if (sameSet(codes, at.extra)) return { unchanged: true, hospitalId, extra: visibleTo(actor, at.extra) };

  const added = codes.filter((c) => !at.extra.includes(c));
  const missing = added.filter((c) => !access.can(actor.access, c, hospitalId));
  if (missing.length) {
    throw new ValidationError({ privileges: `You cannot grant privileges you do not have at ${at.hospitalName}: ${await privilegeNames(missing)}.` });
  }
  await privileges.setUserPrivileges(userId, hospitalId, codes, actor.id);
  return { hospitalId, extra: visibleTo(actor, codes) };
}

/* ---------- System administrator flag ---------- */

async function changeSystemAdmin(user, value, actor) {
  ensureNotProtected(actor, user);
  if (!actor.access.systemAdmin) throw forbidden('Only a system administrator can change who is a system administrator.');
  if (user.username === BUILT_IN_ADMIN && !value) throw new ValidationError({ isSystemAdmin: 'HSCALEADMIN is always a system administrator.' });
  if (user.id === actor.id && !value) throw new ValidationError({ isSystemAdmin: 'You cannot remove your own system administrator access.' });
  if (!value && (await privileges.countActiveSystemAdmins(user.id)) === 0) {
    throw new ValidationError({ isSystemAdmin: 'HScale must keep at least one active system administrator.' });
  }
  if (!value && user.fields.roleCode === 'ADMIN' && !user.memberships.some((m) => m.roleCode !== 'ADMIN')) {
    throw new ValidationError({ isSystemAdmin: 'Choose a main role other than System Administrator first, so the user keeps a role in a hospital.' });
  }
  await privileges.setSystemAdmin(user.id, value, actor.id);
}

module.exports = {
  P,
  BUILT_IN_ADMIN,
  SYSTEM_ONLY,
  listPrivileges: privileges.listPrivileges,
  listVisiblePrivileges,
  visibleTo,
  permissionsFor,
  ensureNotProtected,
  canEditRolePrivileges,
  ensureCanView,
  ensureCanChangeMemberships,
  getRolePrivileges,
  prepareRolePrivileges,
  setRolePrivilegeRows: privileges.setRolePrivileges,
  getUserPrivileges,
  setUserPrivileges,
  changeSystemAdmin,
  pruneUserPrivileges: privileges.pruneUserPrivileges,
  countActiveSystemAdmins: privileges.countActiveSystemAdmins,
};

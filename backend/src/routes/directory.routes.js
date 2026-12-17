'use strict';

const express = require('express');
const directory = require('../repositories/directory.repository');
const admin = require('../services/admin.service');
const facilityService = require('../services/facility.service');
const facilityRepo = require('../repositories/facility.repository');
const privilegeService = require('../services/privilege.service');
const catalogService = require('../services/catalog.service');
const access = require('../services/access');
const { requireAuth, requirePrivilege, requireSystemAdmin } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');

const { P } = privilegeService;
const can = (...codes) => requirePrivilege(...codes);

const router = express.Router();
const ROLE_CODE = /^[A-Z0-9_]{1,30}$/;

// Every route needs a signed-in user. Route guards only decide whether a screen is reachable at all;
// handlers then limit the data and actions to the hospitals where the privilege is held.
router.use(requireAuth);

const badRequest = (res, message) => res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
const notFound = (res, message) => res.status(404).json({ error: { code: 'NOT_FOUND', message } });
const forbidden = (res, message) => res.status(403).json({ error: { code: 'FORBIDDEN', message } });

/** Wraps a handler that takes a positive integer :id; answers 400 for anything else. */
const withId = (label, fn) =>
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!/^\d+$/.test(req.params.id) || id < 1 || id > 2147483647) return badRequest(res, `Invalid ${label} id.`);
    res.set('Cache-Control', 'no-store');
    await fn(id, req, res);
  });

/** Hospital ids where the user may see users (null = all, for a system administrator). */
const userScope = (req) => (req.user.access.systemAdmin ? null : access.hospitalsWith(req.user.access, P.USERS_ACCESS));

/**
 * Reads the optional ?hospital=<id> filter and intersects it with the hospitals the user can see.
 * Returns the hospital-id list to query (null = all), or undefined after answering 400/404 itself.
 */
async function scopedHospitals(req, res) {
  const scope = userScope(req);
  const raw = req.query.hospital;
  if (raw === undefined) return scope;
  if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw) || Number(raw) < 1 || Number(raw) > 2147483647) {
    badRequest(res, 'Invalid hospital id.');
    return undefined;
  }
  const id = Number(raw);
  const visible = scope === null ? (await directory.listHospitals()).some((h) => h.id === id) : scope.includes(id);
  if (!visible) {
    notFound(res, 'Hospital not found.');
    return undefined;
  }
  return [id];
}

/**
 * Per-hospital lists and the privileges to view and change each. Order statuses and priorities can be seen by
 * anyone who can open the hospital (they are shown on every order); changing them needs ORDER_LISTS_EDIT.
 */
const LIST_PRIVILEGES = {
  'procedure-codes': { view: P.PROCEDURE_CODES_VIEW, edit: P.PROCEDURE_CODES_EDIT, label: 'procedure codes' },
  'diagnosis-codes': { view: P.DIAGNOSIS_CODES_VIEW, edit: P.DIAGNOSIS_CODES_EDIT, label: 'diagnosis codes' },
  'insurance-companies': { view: P.INSURANCE_VIEW, edit: P.INSURANCE_EDIT, label: 'insurance companies' },
  'order-statuses': { view: null, edit: P.ORDER_LISTS_EDIT, label: 'order statuses' },
  'order-priorities': { view: null, edit: P.ORDER_LISTS_EDIT, label: 'order priorities' },
};

// Privileges that let someone open a hospital: to see its users, edit it, or see or manage its imaging centers or lists.
const HOSPITAL_OPENERS = [
  P.USERS_ACCESS,
  P.HOSPITALS_ADD,
  P.IMAGING_FACILITIES_ADD,
  ...new Set(Object.values(LIST_PRIVILEGES).flatMap((l) => [l.view, l.edit]).filter(Boolean)),
];

/** Hospitals the user may open. */
function hospitalScope(req) {
  const a = req.user.access;
  if (a.systemAdmin) return null;
  return [...new Set(HOSPITAL_OPENERS.flatMap((code) => access.hospitalsWith(a, code)))];
}

/** Per-hospital action flags for the browser, so it can show only the buttons that will work. */
function hospitalPermissions(req, hospitalId) {
  const a = req.user.access;
  return {
    viewUsers: access.can(a, P.USERS_ACCESS, hospitalId),
    editUsers: access.can(a, P.USERS_EDIT, hospitalId),
    editHospital: access.can(a, P.HOSPITALS_ADD, hospitalId),
    manageImaging: access.can(a, P.IMAGING_FACILITIES_ADD, hospitalId),
    // { procedures: { view, edit }, diagnoses: …, insurance: …, statuses: …, priorities: … }
    lists: Object.fromEntries(
      Object.entries(LIST_TABS).map(([tab, kind]) => [tab, { view: canViewList(req, kind, hospitalId), edit: access.can(a, LIST_PRIVILEGES[kind].edit, hospitalId) }])
    ),
  };
}

const LIST_TABS = { procedures: 'procedure-codes', diagnoses: 'diagnosis-codes', insurance: 'insurance-companies', statuses: 'order-statuses', priorities: 'order-priorities' };

/** Viewing a list needs its view privilege or its edit privilege at that hospital (or, with none, opening it). */
function canViewList(req, kind, hospitalId) {
  const { view, edit } = LIST_PRIVILEGES[kind];
  const a = req.user.access;
  return access.can(a, edit, hospitalId) || (view ? access.can(a, view, hospitalId) : canOpenHospital(req, hospitalId));
}

/** True when the user may open this hospital (and so read its procedure codes, diagnosis codes and insurers). */
function canOpenHospital(req, hospitalId) {
  return HOSPITAL_OPENERS.some((code) => access.can(req.user.access, code, hospitalId));
}

/* ---------- Hospitals ---------- */

router.get(
  '/hospitals',
  can(...HOSPITAL_OPENERS),
  asyncHandler(async (req, res) => {
    const hospitals = await directory.listHospitals(hospitalScope(req));
    res.json({ hospitals: hospitals.map((h) => ({ ...h, permissions: hospitalPermissions(req, h.id) })) });
  })
);

// A new hospital is outside every existing hospital, so only a system administrator can create one.
router.post(
  '/hospitals',
  requireSystemAdmin,
  asyncHandler(async (req, res) => {
    res.status(201).json({ hospital: await facilityService.createHospital(req.body, req.user) });
  })
);

router.get(
  '/hospitals/:id',
  can(...HOSPITAL_OPENERS),
  withId('hospital', async (id, req, res) => {
    const scope = hospitalScope(req);
    if (scope !== null && !scope.includes(id)) return notFound(res, 'Hospital not found.');
    res.json({ hospital: { ...(await facilityService.getHospital(id)), permissions: hospitalPermissions(req, id) } });
  })
);

router.put(
  '/hospitals/:id',
  can(P.HOSPITALS_ADD),
  withId('hospital', async (id, req, res) => {
    if (!access.can(req.user.access, P.HOSPITALS_ADD, id)) return forbidden(res, 'You cannot edit this hospital.');
    res.json(await facilityService.updateHospital(id, req.body, req.user));
  })
);

/* ---------- Imaging centers (each belongs to one hospital) ---------- */

const canManageImaging = can(P.IMAGING_FACILITIES_ADD);

router.get('/modalities', canManageImaging, asyncHandler(async (req, res) => res.json({ modalities: await facilityRepo.listModalities() })));

router.get(
  '/hospitals/:id/imaging-centers',
  canManageImaging,
  withId('hospital', async (id, req, res) => {
    if (!access.can(req.user.access, P.IMAGING_FACILITIES_ADD, id)) return notFound(res, 'Hospital not found.');
    await facilityService.getHospital(id);
    res.json({ facilities: await facilityRepo.listFacilities(id) });
  })
);

router.post(
  '/hospitals/:id/imaging-centers',
  canManageImaging,
  withId('hospital', async (id, req, res) => {
    if (!access.can(req.user.access, P.IMAGING_FACILITIES_ADD, id)) return forbidden(res, 'You cannot add imaging centers to this hospital.');
    res.status(201).json({ facility: await facilityService.createFacility(id, req.body, req.user) });
  })
);

// A center belonging to a hospital the user cannot manage answers "not found".
router.get(
  '/imaging-centers/:id',
  canManageImaging,
  withId('imaging center', async (id, req, res) => {
    const facility = await facilityService.getFacility(id);
    if (!access.can(req.user.access, P.IMAGING_FACILITIES_ADD, facility.hospitalId)) return notFound(res, 'Imaging center not found.');
    res.json({ facility });
  })
);

router.put(
  '/imaging-centers/:id',
  canManageImaging,
  withId('imaging center', async (id, req, res) => {
    const facility = await facilityService.getFacility(id);
    if (!access.can(req.user.access, P.IMAGING_FACILITIES_ADD, facility.hospitalId)) return notFound(res, 'Imaging center not found.');
    res.json(await facilityService.updateFacility(id, req.body, req.user));
  })
);

/* ---------- Roles ----------
   ?hospital=<id>: that hospital's own roles. Without it: the default roles a new hospital starts with, with user
   counts across the hospitals the user can see. Each service call checks who may change which roles. */

router.get(
  '/roles',
  can(P.USERS_ACCESS),
  asyncHandler(async (req, res) => {
    const scope = await scopedHospitals(req, res);
    if (scope === undefined) return;
    const hospitalId = req.query.hospital !== undefined ? scope[0] : null;
    res.json({ roles: await directory.listRoles({ hospitalId, countHospitalIds: hospitalId ? null : scope }) });
  })
);

// Roles at several hospitals at once, for the user form (each hospital row offers that hospital's roles).
router.get(
  '/hospital-roles',
  can(P.USERS_ACCESS),
  asyncHandler(async (req, res) => {
    const scope = userScope(req);
    const ids = scope === null ? (await directory.listHospitals()).map((h) => h.id) : scope;
    res.json({ rolesByHospital: ids.length ? await directory.rolesByHospital(ids) : {} });
  })
);

router.post(
  '/roles',
  can(P.USERS_EDIT),
  asyncHandler(async (req, res) => {
    res.status(201).json({ role: await admin.createRole(req.body, req.user) });
  })
);

router.get(
  '/roles/:id',
  can(P.USERS_ACCESS),
  withId('role', async (id, req, res) => {
    res.json({ role: await admin.getRoleForEditor(id, req.user) });
  })
);

router.put(
  '/roles/:id',
  can(P.USERS_EDIT),
  withId('role', async (id, req, res) => {
    res.json(await admin.updateRole(id, req.body, req.user));
  })
);

router.delete(
  '/roles/:id',
  can(P.USERS_EDIT),
  withId('role', async (id, req, res) => {
    res.json({ deleted: await admin.deleteRole(id, req.query, req.user) });
  })
);

/* ---------- Users ---------- */

router.get(
  '/users',
  can(P.USERS_ACCESS),
  asyncHandler(async (req, res) => {
    const scope = await scopedHospitals(req, res);
    if (scope === undefined) return;
    const role = req.query.role;
    if (role !== undefined) {
      if (typeof role !== 'string' || !ROLE_CODE.test(role)) return badRequest(res, 'Invalid role code.');
      const at = req.query.hospital !== undefined ? scope[0] : null;
      if (!(await directory.roleExists(role, at))) return notFound(res, `Role ${role} does not exist.`);
    }
    res.json({ users: await directory.listUsers(role ?? null, scope) });
  })
);

router.post(
  '/users',
  can(P.USERS_EDIT),
  asyncHandler(async (req, res) => {
    res.status(201).json({ user: await admin.createUser(req.body, req.user) });
  })
);

router.get(
  '/users/:id',
  can(P.USERS_ACCESS),
  withId('user', async (id, req, res) => {
    res.json({ user: await admin.getUserForEditor(id, req.user) });
  })
);

router.put(
  '/users/:id',
  can(P.USERS_EDIT),
  withId('user', async (id, req, res) => {
    res.json(await admin.updateUser(id, req.body, req.user));
  })
);

router.post(
  '/users/:id/reset-password',
  can(P.USERS_RESET_PASSWORD),
  withId('user', async (id, req, res) => {
    res.json({ reset: await admin.resetPassword(id, req.body, req.user) });
  })
);

router.delete(
  '/users/:id',
  can(P.USERS_DELETE),
  withId('user', async (id, req, res) => {
    res.json({ deleted: await admin.deleteUser(id, req.query, req.user) });
  })
);

/* ---------- Privileges ---------- */

router.get(
  '/privileges',
  can(P.USERS_ACCESS),
  asyncHandler(async (req, res) => {
    res.json({ privileges: await privilegeService.listVisiblePrivileges(req.user) });
  })
);

router.get(
  '/users/:id/privileges',
  can(P.USERS_ACCESS),
  withId('user', async (id, req, res) => {
    res.json(await privilegeService.getUserPrivileges(id, req.user));
  })
);

router.put(
  '/users/:id/privileges',
  can(P.PRIVILEGES_EDIT),
  withId('user', async (id, req, res) => {
    res.json(await privilegeService.setUserPrivileges(id, req.body, req.user));
  })
);

/* ---------- Procedure codes, diagnosis codes, insurance companies (per hospital) ---------- */

router.get('/catalog-lookups', can(...HOSPITAL_OPENERS), (req, res) => res.json(catalogService.lookups()));

// Each list has its own view and edit privilege, checked at the entry's hospital. Without the view privilege
// the list answers 403 when the hospital can be opened, and "not found" when it cannot.
for (const kind of catalogService.KINDS) {
  const { view, edit, label } = LIST_PRIVILEGES[kind];
  const viewGuard = view ? can(view, edit) : can(...HOSPITAL_OPENERS);
  const refuse = (req, res, hospitalId, verb) =>
    canOpenHospital(req, hospitalId)
      ? forbidden(res, `You do not have the privilege to ${verb} this hospital's ${label}.`)
      : notFound(res, 'Not found.');

  router.get(
    `/hospitals/:id/${kind}`,
    viewGuard,
    withId('hospital', async (id, req, res) => {
      if (!canViewList(req, kind, id)) return refuse(req, res, id, 'view');
      res.json({ entries: await catalogService.list(kind, id) });
    })
  );

  router.post(
    `/hospitals/:id/${kind}`,
    can(edit),
    withId('hospital', async (id, req, res) => {
      if (!access.can(req.user.access, edit, id)) return refuse(req, res, id, 'change');
      res.status(201).json({ entry: await catalogService.create(kind, id, req.body, req.user) });
    })
  );

  /** Loads an entry and checks the privilege at its hospital (null: viewing). Answers the refusal itself. */
  const loadEntry = async (id, req, res, privilege) => {
    const entry = await catalogService.get(kind, id);
    const allowed = privilege ? access.can(req.user.access, privilege, entry.hospitalId) : canViewList(req, kind, entry.hospitalId);
    if (!allowed) {
      refuse(req, res, entry.hospitalId, privilege ? 'change' : 'view');
      return null;
    }
    return entry;
  };

  router.get(
    `/${kind}/:id`,
    viewGuard,
    withId('entry', async (id, req, res) => {
      const entry = await loadEntry(id, req, res, null);
      if (entry) res.json({ entry: { ...entry, canEdit: access.can(req.user.access, edit, entry.hospitalId) } });
    })
  );

  router.put(
    `/${kind}/:id`,
    can(edit),
    withId('entry', async (id, req, res) => {
      if (await loadEntry(id, req, res, edit)) res.json(await catalogService.update(kind, id, req.body, req.user));
    })
  );

  router.delete(
    `/${kind}/:id`,
    can(edit),
    withId('entry', async (id, req, res) => {
      if (await loadEntry(id, req, res, edit)) res.json({ deleted: await catalogService.remove(kind, id, req.query.version) });
    })
  );
}

module.exports = router;

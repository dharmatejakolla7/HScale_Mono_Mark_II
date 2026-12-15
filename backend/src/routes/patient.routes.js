'use strict';

const express = require('express');
const patientService = require('../services/patient.service');
const { P } = require('../services/privilege.service');
const { requireAuth, requirePrivilege } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');
const { receiveFile, sendDocument } = require('../middleware/upload');

const router = express.Router();
router.use(requireAuth);

// Every patient route needs "Can access patients" at some hospital; the service then limits each request to the
// hospitals where the patient is registered and the privilege is held.
router.use(requirePrivilege(P.PATIENTS_ACCESS));

const badRequest = (res, message) => res.status(400).json({ error: { code: 'BAD_REQUEST', message } });

const withIds = (fn) =>
  asyncHandler(async (req, res) => {
    const ids = {};
    for (const key of ['id', 'docId']) {
      if (req.params[key] === undefined) continue;
      if (!/^\d{1,15}$/.test(req.params[key]) || Number(req.params[key]) < 1) return badRequest(res, 'Invalid id.');
      ids[key] = Number(req.params[key]);
    }
    res.set('Cache-Control', 'no-store');
    await fn(ids, req, res);
  });


router.get('/lookups', (req, res) => res.json(patientService.lookups()));

router.get(
  '/dashboard',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await patientService.dashboard(req.user));
  })
);

// ?for=view: hospitals where the user can see patients; otherwise where they can register them.
router.get(
  '/hospitals',
  asyncHandler(async (req, res) => {
    res.json({ hospitals: await patientService.hospitalsFor(req.user, req.query.for === 'view' ? P.PATIENTS_ACCESS : P.PATIENTS_EDIT) });
  })
);

// Active insurance companies at the hospitals where the user can register / edit patients.
router.get(
  '/insurers',
  requirePrivilege(P.PATIENTS_EDIT),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ insurers: await patientService.insurers(req.user) });
  })
);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ patients: await patientService.search(req.user, req.query) });
  })
);

router.post(
  '/',
  requirePrivilege(P.PATIENTS_EDIT),
  asyncHandler(async (req, res) => {
    res.status(201).json({ patient: await patientService.register(req.user, req.body) });
  })
);

router.get(
  '/:id',
  withIds(async ({ id }, req, res) => {
    res.json({ patient: await patientService.getChart(req.user, id) });
  })
);

router.put(
  '/:id',
  requirePrivilege(P.PATIENTS_EDIT),
  withIds(async ({ id }, req, res) => {
    res.json(await patientService.update(req.user, id, req.body));
  })
);

router.post(
  '/:id/hospitals',
  requirePrivilege(P.PATIENTS_EDIT),
  withIds(async ({ id }, req, res) => {
    res.json(await patientService.linkHospital(req.user, id, req.body));
  })
);

router.delete(
  '/:id',
  requirePrivilege(P.PATIENTS_DELETE),
  withIds(async ({ id }, req, res) => {
    res.json({ deleted: await patientService.remove(req.user, id, req.query) });
  })
);

router.get(
  '/:id/audit',
  requirePrivilege(P.PATIENTS_AUDIT),
  withIds(async ({ id }, req, res) => {
    res.json({ audit: await patientService.getAudit(req.user, id) });
  })
);

/* ---------- Documents ---------- */

router.get(
  '/:id/documents',
  requirePrivilege(P.DOCUMENTS_VIEW),
  withIds(async ({ id }, req, res) => {
    res.json({ documents: await patientService.listDocuments(req.user, id) });
  })
);

router.post(
  '/:id/documents',
  requirePrivilege(P.DOCUMENTS_ADD),
  receiveFile,
  withIds(async ({ id }, req, res) => {
    res.status(201).json({ document: await patientService.addDocument(req.user, id, req.file, req.body) });
  })
);

router.get(
  '/:id/documents/:docId/file',
  requirePrivilege(P.DOCUMENTS_VIEW),
  withIds(async ({ id, docId }, req, res) => {
    const { doc, full } = await patientService.getDocumentFile(req.user, id, docId);
    sendDocument(res, { file: full, mimeType: doc.mimeType, fileName: doc.fileName || doc.title, download: req.query.download === '1' });
  })
);

router.delete(
  '/:id/documents/:docId',
  requirePrivilege(P.DOCUMENTS_DELETE),
  withIds(async ({ id, docId }, req, res) => {
    res.json({ deleted: await patientService.deleteDocument(req.user, id, docId) });
  })
);

module.exports = router;

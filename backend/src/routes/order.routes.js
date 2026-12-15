'use strict';

const express = require('express');
const orderService = require('../services/order.service');
const { P } = require('../services/privilege.service');
const { requireAuth, requirePrivilege } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');
const { receiveFile, sendDocument } = require('../middleware/upload');

const router = express.Router();
router.use(requireAuth);

// The Orders screen needs "Can access orders" at some hospital; each request is then limited to the order's hospital.
router.use(requirePrivilege(P.ORDERS_ACCESS));

const badRequest = (res, message) => res.status(400).json({ error: { code: 'BAD_REQUEST', message } });

const withId = (fn) =>
  asyncHandler(async (req, res) => {
    if (!/^\d{1,15}$/.test(req.params.id) || Number(req.params.id) < 1) return badRequest(res, 'Invalid id.');
    res.set('Cache-Control', 'no-store');
    await fn(Number(req.params.id), req, res);
  });

router.get(
  '/hospitals',
  asyncHandler(async (req, res) => {
    res.json({ hospitals: await orderService.hospitalsFor(req.user, req.query.for === 'add' ? P.ORDERS_ADD : P.ORDERS_ACCESS) });
  })
);

router.get(
  '/lists/:id',
  withId(async (hospitalId, req, res) => {
    res.json(await orderService.formLists(req.user, hospitalId));
  })
);

// ?q=any part of a name, user name or NPI. Needs "Can add orders" or "Can edit orders" at that hospital.
router.get(
  '/physicians/:id',
  withId(async (hospitalId, req, res) => {
    res.json({ physicians: await orderService.searchPhysicians(req.user, hospitalId, req.query.q) });
  })
);

router.get(
  '/patients/:id',
  withId(async (hospitalId, req, res) => {
    res.json({ patients: await orderService.searchPatients(req.user, hospitalId, req.query.q) });
  })
);

// ?patientId=internal patient id. The patient's visits at the hospital, for "add to an existing visit".
router.get(
  '/visits/:id',
  withId(async (hospitalId, req, res) => {
    res.json({ visits: await orderService.listVisits(req.user, hospitalId, req.query.patientId), patientClasses: orderService.PATIENT_CLASSES });
  })
);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await orderService.list(req.user, req.query));
  })
);

router.post(
  '/',
  requirePrivilege(P.ORDERS_ADD),
  asyncHandler(async (req, res) => {
    res.status(201).json({ order: await orderService.create(req.user, req.body) });
  })
);

router.get(
  '/:id',
  withId(async (id, req, res) => {
    res.json({ order: await orderService.get(req.user, id) });
  })
);

router.get(
  '/:id/audit',
  requirePrivilege(P.ORDERS_AUDIT),
  withId(async (id, req, res) => {
    res.json({ audit: await orderService.getAudit(req.user, id) });
  })
);

router.get(
  '/:id/results',
  requirePrivilege(P.ORDER_RESULTS_VIEW),
  withId(async (id, req, res) => {
    res.json(await orderService.listResults(req.user, id));
  })
);

router.get(
  '/:id/results/:resultId/pdf',
  requirePrivilege(P.ORDER_RESULTS_VIEW),
  withId(async (id, req, res) => {
    if (!/^\d{1,15}$/.test(req.params.resultId) || Number(req.params.resultId) < 1) return badRequest(res, 'Invalid id.');
    const { order, result, file } = await orderService.getResultPdf(req.user, id, Number(req.params.resultId));
    sendDocument(res, {
      buffer: result.pdf,
      file,
      mimeType: 'application/pdf',
      fileName: `${order.accessionNumber}-result-${result.id}.pdf`,
      download: req.query.download === '1',
    });
  })
);

/* ---------- Documents ---------- */

const docId = (req, res) => {
  if (!/^\d{1,15}$/.test(req.params.docId) || Number(req.params.docId) < 1) {
    badRequest(res, 'Invalid id.');
    return null;
  }
  return Number(req.params.docId);
};

router.get('/documents/lookups', (req, res) => res.json(orderService.documentLookups()));

router.get(
  '/:id/documents',
  requirePrivilege(P.ORDER_DOCUMENTS_VIEW),
  withId(async (id, req, res) => {
    res.json({ documents: await orderService.listDocuments(req.user, id) });
  })
);

router.post(
  '/:id/documents',
  requirePrivilege(P.ORDER_DOCUMENTS_ADD),
  receiveFile,
  withId(async (id, req, res) => {
    res.status(201).json({ document: await orderService.addDocument(req.user, id, req.file, req.body) });
  })
);

router.get(
  '/:id/documents/:docId/file',
  requirePrivilege(P.ORDER_DOCUMENTS_VIEW),
  withId(async (id, req, res) => {
    const documentId = docId(req, res);
    if (documentId === null) return;
    const { doc, full } = await orderService.getDocumentFile(req.user, id, documentId);
    sendDocument(res, { file: full, mimeType: doc.mimeType, fileName: doc.fileName || doc.title, download: req.query.download === '1' });
  })
);

router.delete(
  '/:id/documents/:docId',
  requirePrivilege(P.ORDER_DOCUMENTS_DELETE),
  withId(async (id, req, res) => {
    const documentId = docId(req, res);
    if (documentId === null) return;
    res.json({ deleted: await orderService.deleteDocument(req.user, id, documentId) });
  })
);

router.put(
  '/:id',
  requirePrivilege(P.ORDERS_EDIT),
  withId(async (id, req, res) => {
    res.json(await orderService.update(req.user, id, req.body));
  })
);

router.delete(
  '/:id',
  requirePrivilege(P.ORDERS_DELETE),
  withId(async (id, req, res) => {
    res.json({ deleted: await orderService.remove(req.user, id, req.query.version) });
  })
);

module.exports = router;

'use strict';

const express = require('express');
const settings = require('../services/settings.service');
const folders = require('../services/document-folder.service');
const { P } = require('../services/privilege.service');
const { requireAuth, requirePrivilege } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');

const router = express.Router();
router.use(requireAuth);

router.get(
  '/',
  requirePrivilege(P.SETTINGS_ACCESS),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await settings.list(req.user));
  })
);

router.put(
  '/',
  requirePrivilege(P.SETTINGS_EDIT),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await settings.update(req.body, req.user));
  })
);

const noStore = (res) => res.set('Cache-Control', 'no-store');
const folderId = (req) => (/^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : 0);

router.get(
  '/document-folders',
  requirePrivilege(P.SETTINGS_ACCESS),
  asyncHandler(async (req, res) => {
    noStore(res).json({ canEdit: settings.canEdit(req.user), ...(await folders.list()) });
  })
);

router.get(
  '/document-folders/move',
  requirePrivilege(P.SETTINGS_ACCESS),
  asyncHandler(async (req, res) => {
    noStore(res).json(folders.moveStatus());
  })
);

router.post(
  '/document-folders',
  requirePrivilege(P.SETTINGS_EDIT),
  asyncHandler(async (req, res) => {
    noStore(res).status(201).json(await folders.addFolder(req.body, req.user));
  })
);

router.delete(
  '/document-folders/move',
  requirePrivilege(P.SETTINGS_EDIT),
  asyncHandler(async (req, res) => {
    noStore(res).json(folders.clearMoveStatus());
  })
);

router.post(
  '/document-folders/move',
  requirePrivilege(P.SETTINGS_EDIT),
  asyncHandler(async (req, res) => {
    noStore(res).status(202).json(await folders.startMove(req.body, req.user));
  })
);

router.post(
  '/document-folders/:id/activate',
  requirePrivilege(P.SETTINGS_EDIT),
  asyncHandler(async (req, res) => {
    noStore(res).json(await folders.activateFolder(folderId(req), req.user));
  })
);

router.delete(
  '/document-folders/:id',
  requirePrivilege(P.SETTINGS_EDIT),
  asyncHandler(async (req, res) => {
    noStore(res).json(await folders.removeFolder(folderId(req), req.user));
  })
);

module.exports = router;

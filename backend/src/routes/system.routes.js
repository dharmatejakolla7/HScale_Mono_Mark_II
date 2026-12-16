'use strict';

const express = require('express');
const config = require('../config');
const { getPool } = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');
const updateCheck = require('../services/update-check.service');
const updateRunner = require('../services/update-runner.service');
const { HttpError } = require('../utils/http-errors');

const router = express.Router();

async function databaseInfo() {
  try {
    const pool = await getPool();
    const result = await pool.request().query(`
      SELECT DB_NAME() AS DatabaseName,
             CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(50)) AS ProductVersion,
             CAST(SERVERPROPERTY('Edition') AS NVARCHAR(100)) AS Edition,
             LEFT(@@VERSION, CHARINDEX(' (', @@VERSION + ' (') - 1) AS Product;`);
    const row = result.recordset[0];
    return {
      connected: true,
      database: row.DatabaseName,
      product: row.Product,
      version: row.ProductVersion,
      edition: row.Edition,
    };
  } catch (err) {
    return { connected: false, error: err.message };
  }
}

router.get(
  '/health',
  asyncHandler(async (req, res) => {
    const db = await databaseInfo();
    res.status(db.connected ? 200 : 503).json({
      status: db.connected ? 'ok' : 'degraded',
      service: config.serviceName,
      database: db.connected ? 'connected' : 'unavailable',
      time: new Date(),
    });
  })
);

router.get(
  '/system/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({
      service: {
        name: config.serviceName,
        version: config.version,
        uptimeSeconds: Math.round(process.uptime()),
        node: process.version,
        httpPort: config.http.port,
        httpsPort: config.https.port,
      },
      database: await databaseInfo(),
      serverTime: new Date(),
    });
  })
);

// Answers from the last GitHub check, which sign-in starts. Details and the update button are for HSCALEADMIN only.
router.get(
  '/system/updates',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await updateCheck.getStatus(req.user));
  })
);

function requireUpdateAdmin(req, res, next) {
  if (req.user.username !== 'HSCALEADMIN') return next(new HttpError(403, 'FORBIDDEN', 'Only HSCALEADMIN can update the system.'));
  return next();
}

// Starts the elevated Windows task that installs the update. The answer comes back before the service is stopped.
router.post(
  '/system/update',
  requireAuth,
  requireUpdateAdmin,
  asyncHandler(async (req, res) => {
    updateRunner.start();
    res.status(202).json({ started: true });
  })
);

router.get(
  '/system/update-status',
  requireAuth,
  requireUpdateAdmin,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(updateRunner.status());
  })
);

module.exports = router;

'use strict';

const express = require('express');
const config = require('../config');
const { getPool } = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');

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

module.exports = router;

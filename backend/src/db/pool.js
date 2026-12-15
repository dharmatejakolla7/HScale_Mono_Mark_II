'use strict';

const sql = require('mssql');
const config = require('../config');

let poolPromise = null;

function getPool() {
  if (!poolPromise) {
    const pool = new sql.ConnectionPool({
      server: config.db.server,
      port: config.db.port,
      database: config.db.database,
      user: config.db.user,
      password: config.db.password,
      options: {
        encrypt: true,
        trustServerCertificate: config.db.trustServerCertificate,
        appName: config.serviceName,
      },
      pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
    });
    poolPromise = pool.connect().catch((err) => {
      poolPromise = null;
      throw err;
    });
  }
  return poolPromise;
}

async function closePool() {
  if (!poolPromise) return;
  const pending = poolPromise;
  poolPromise = null;
  try {
    const pool = await pending;
    await pool.close();
  } catch {
    // pool never connected; nothing to close
  }
}

module.exports = { sql, getPool, closePool };

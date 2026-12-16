'use strict';

const http = require('http');
const https = require('https');
const config = require('./config');
const logger = require('./utils/logger');
const { createApp } = require('./app');
const { ensureCertificate } = require('./utils/certificate');
const { getPool, closePool } = require('./db/pool');
const updateCheck = require('./services/update-check.service');

function listen(server, port, label) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, config.http.host, () => {
      logger.info(`${config.serviceName} ${label} listening on ${config.http.host}:${port}`);
      resolve(server);
    });
  });
}

async function start() {
  logger.info(`Starting ${config.serviceName} v${config.version} (Node ${process.version})`);
  const app = createApp();

  const servers = [
    await listen(http.createServer(app), config.http.port, 'HTTP'),
    await listen(https.createServer(ensureCertificate(), app), config.https.port, 'HTTPS'),
  ];

  getPool()
    .then(() => {
      logger.info(`Connected to SQL Server ${config.db.server}:${config.db.port}/${config.db.database}`);
      return updateCheck.logDriftAtStartup();
    })
    .catch((err) => logger.error('Initial database connection failed; will retry on next request', err));

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, shutting down ${config.serviceName}`);
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    await closePool();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  logger.error(`${config.serviceName} failed to start`, err);
  process.exit(1);
});

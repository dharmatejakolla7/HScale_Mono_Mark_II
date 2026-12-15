'use strict';

/**
 * Installs and starts the HScaleExpress Windows service. Run from an elevated (Administrator) terminal:
 *   npm run service:install
 */

const path = require('path');
const { Service } = require('node-windows');
const config = require('../backend/src/config');

const svc = new Service({
  name: config.serviceName,
  description: `HScale Hospital Information System - web and API host (HTTP ${config.http.port}, HTTPS ${config.https.port}).`,
  script: path.join(config.rootDir, 'backend', 'src', 'server.js'),
  workingDirectory: config.rootDir,
  env: [{ name: 'NODE_ENV', value: 'production' }],
  wait: 2,
  grow: 0.5,
  maxRestarts: 10,
});

svc.on('install', () => {
  console.log(`${config.serviceName} installed. Starting...`);
  svc.start();
});
svc.on('alreadyinstalled', () => {
  console.log(`${config.serviceName} is already installed. Run "npm run service:uninstall" first to reinstall.`);
});
svc.on('start', () => {
  console.log(`${config.serviceName} started.`);
  console.log(`  http://localhost:${config.http.port}`);
  console.log(`  https://localhost:${config.https.port}`);
});
svc.on('error', (err) => {
  console.error(`Service error: ${err}`);
  process.exitCode = 1;
});

svc.install();

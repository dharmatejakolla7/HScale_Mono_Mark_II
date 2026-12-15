'use strict';

/**
 * Stops and removes the HScaleExpress Windows service. Run from an elevated (Administrator) terminal:
 *   npm run service:uninstall
 */

const path = require('path');
const { Service } = require('node-windows');
const config = require('../backend/src/config');

const svc = new Service({
  name: config.serviceName,
  script: path.join(config.rootDir, 'backend', 'src', 'server.js'),
});

svc.on('uninstall', () => console.log(`${config.serviceName} uninstalled.`));
svc.on('alreadyuninstalled', () => console.log(`${config.serviceName} is not installed.`));
svc.on('error', (err) => {
  console.error(`Service error: ${err}`);
  process.exitCode = 1;
});

svc.uninstall();

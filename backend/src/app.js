'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const config = require('./config');
const authRoutes = require('./routes/auth.routes');
const systemRoutes = require('./routes/system.routes');
const directoryRoutes = require('./routes/directory.routes');
const patientRoutes = require('./routes/patient.routes');
const orderRoutes = require('./routes/order.routes');
const settingsRoutes = require('./routes/settings.routes');
const { readSession, requirePageAuth } = require('./middleware/auth');
const { apiNotFound, errorHandler } = require('./middleware/errors');

/** Short hash of every script and stylesheet, so any change to them yields new asset URLs. */
function computeAssetVersion() {
  const hash = crypto.createHash('sha256');
  for (const dir of ['js', 'css']) {
    const full = path.join(config.paths.publicDir, dir);
    for (const name of fs.readdirSync(full).sort()) {
      hash.update(name);
      hash.update(fs.readFileSync(path.join(full, name)));
    }
  }
  return hash.digest('hex').slice(0, 12);
}

/** Reads an HTML page and appends ?v=<version> to its local /js and /css references. */
function loadVersionedPage(file, version) {
  const html = fs.readFileSync(file, 'utf8');
  return html.replace(/(src|href)="(\/(?:js|css)\/[^"?]+)"/g, `$1="$2?v=${version}"`);
}

function createApp() {
  const app = express();
  const assetVersion = computeAssetVersion();
  const pages = {
    login: loadVersionedPage(path.join(config.paths.publicDir, 'index.html'), assetVersion),
    app: loadVersionedPage(path.join(config.paths.viewsDir, 'app.html'), assetVersion),
  };
  const sendPage = (res, name) => res.set('Cache-Control', 'no-store').type('html').send(pages[name]);
  app.disable('x-powered-by');

  app.use(
    helmet({
      contentSecurityPolicy: {
        // The same app is served over plain HTTP on 5050, so requests must not be upgraded to HTTPS.
        // frame-src/object-src 'self': patient documents (PDFs, scans) open in the chart's viewer.
        directives: { upgradeInsecureRequests: null, frameSrc: ["'self'"], objectSrc: ["'self'"], imgSrc: ["'self'", 'data:', 'blob:'] },
      },
      frameguard: { action: 'sameorigin' },
      // HSTS on a self-signed localhost certificate would pin every localhost site to HTTPS.
      strictTransportSecurity: false,
    })
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.use('/api/auth', authRoutes);
  app.use('/api/admin', directoryRoutes);
  app.use('/api/patients', patientRoutes);
  app.use('/api/orders', orderRoutes);
app.use('/api/settings', settingsRoutes);
  app.use('/api', systemRoutes);
  app.use('/api', apiNotFound);

  app.get(['/', '/index.html'], (req, res) => (readSession(req) ? res.redirect('/app') : sendPage(res, 'login')));
  app.get('/app', requirePageAuth, (req, res) => sendPage(res, 'app'));

  // Pages reference scripts as /js/x.js?v=<version>; no-cache still revalidates anything requested without it.
  app.use(
    express.static(config.paths.publicDir, {
      index: false,
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
    })
  );
  app.use((req, res) => res.redirect('/'));
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };

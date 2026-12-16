'use strict';

const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
require('dotenv').config({ path: path.join(ROOT_DIR, '.env'), quiet: true });

function int(name, fallback) {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isFinite(value) ? value : fallback;
}

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing setting ${name} in .env. Run "npm run setup" first.`);
  }
  return value;
}

module.exports = {
  rootDir: ROOT_DIR,
  appName: 'HScale',
  serviceName: process.env.SERVICE_NAME || 'HScaleExpress',
  version: require(path.join(ROOT_DIR, 'package.json')).version,
  env: process.env.NODE_ENV || 'production',

  http: {
    host: process.env.BIND_HOST || '0.0.0.0',
    port: int('HTTP_PORT', 5050),
  },
  https: {
    port: int('HTTPS_PORT', 5443),
    certDir: path.join(ROOT_DIR, 'certs'),
    keyPath: process.env.TLS_KEY_PATH || '',
    certPath: process.env.TLS_CERT_PATH || '',
  },

  db: {
    server: process.env.DB_SERVER || 'localhost',
    port: int('DB_PORT', 1433),
    database: process.env.DB_NAME || 'HScale',
    user: process.env.DB_USER || 'hscale_app',
    get password() {
      return required('DB_PASSWORD');
    },
    trustServerCertificate: process.env.DB_TRUST_SERVER_CERT !== 'false',
  },

  auth: {
    get jwtSecret() {
      return required('JWT_SECRET');
    },
    sessionHours: int('SESSION_HOURS', 8),
    cookieName: 'hs_session',
    maxFailedAttempts: 5,
    lockoutMinutes: 15,
  },

  paths: {
    publicDir: path.join(ROOT_DIR, 'frontend', 'public'),
    viewsDir: path.join(ROOT_DIR, 'frontend', 'views'),
    logsDir: path.join(ROOT_DIR, 'logs'),
    // Uploaded and scanned patient documents. Set DOCUMENTS_DIR to keep them on another drive or share.
    documentsDir: process.env.DOCUMENTS_DIR || path.join(ROOT_DIR, 'storage', 'patient-documents'),
  },

  documents: {
    maxFileMb: int('DOCUMENT_MAX_MB', 25),
  },

  // The update banner compares this instance with the pull requests merged into this GitHub branch.
  updates: {
    repo: /^[\w.-]+\/[\w.-]+$/.test(process.env.UPDATE_REPO || '') ? process.env.UPDATE_REPO : 'dharmatejakolla7/HScale_Mono_Mark_II',
    branch: /^[\w./-]+$/.test(process.env.UPDATE_BRANCH || '') ? process.env.UPDATE_BRANCH : 'main',
    cacheMinutes: Math.max(1, int('UPDATE_CHECK_CACHE_MINUTES', 10)),
    // Testing only: pretend this many merged PRs are waiting, without calling GitHub.
    simulate: Math.min(50, Math.max(0, int('UPDATE_CHECK_SIMULATE', 0))),
  },
};

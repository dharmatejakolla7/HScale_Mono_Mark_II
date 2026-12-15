'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../config');
const logger = require('./logger');

/**
 * Returns { key, cert } for the HTTPS listener. Uses TLS_KEY_PATH / TLS_CERT_PATH when set,
 * otherwise a self-signed certificate under certs/, generated on first use.
 */
function ensureCertificate() {
  const { keyPath, certPath, certDir } = config.https;

  if (keyPath || certPath) {
    if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
      throw new Error(`TLS certificate files not found: ${keyPath} / ${certPath}`);
    }
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }

  const generatedKey = path.join(certDir, 'hscale-key.pem');
  const generatedCert = path.join(certDir, 'hscale-cert.pem');
  if (fs.existsSync(generatedKey) && fs.existsSync(generatedCert)) {
    return { key: fs.readFileSync(generatedKey), cert: fs.readFileSync(generatedCert) };
  }

  const selfsigned = require('selfsigned');
  const host = os.hostname();
  const pems = selfsigned.generate(
    [
      { name: 'commonName', value: host },
      { name: 'organizationName', value: 'HScale' },
    ],
    {
      days: 825,
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        {
          name: 'subjectAltName',
          altNames: [
            { type: 2, value: 'localhost' },
            { type: 2, value: host },
            { type: 7, ip: '127.0.0.1' },
          ],
        },
      ],
    }
  );

  fs.mkdirSync(certDir, { recursive: true });
  fs.writeFileSync(generatedKey, pems.private, { mode: 0o600 });
  fs.writeFileSync(generatedCert, pems.cert);
  logger.info(`Generated self-signed TLS certificate for ${host} in ${certDir}`);
  return { key: pems.private, cert: pems.cert };
}

module.exports = { ensureCertificate };

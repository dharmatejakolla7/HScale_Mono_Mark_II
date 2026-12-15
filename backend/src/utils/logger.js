'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');

fs.mkdirSync(config.paths.logsDir, { recursive: true });
const stream = fs.createWriteStream(path.join(config.paths.logsDir, 'hscale.log'), { flags: 'a' });

function write(level, message) {
  const line = `${new Date().toISOString()} [${level}] ${message}`;
  if (level === 'ERROR') console.error(line);
  else console.log(line);
  stream.write(line + '\n');
}

module.exports = {
  info: (msg) => write('INFO', msg),
  warn: (msg) => write('WARN', msg),
  error: (msg, err) => write('ERROR', err ? `${msg} - ${err.stack || err.message || err}` : msg),
};

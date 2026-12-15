'use strict';

const multer = require('multer');
const config = require('../config');
const { ValidationError } = require('../utils/http-errors');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.documents.maxFileMb * 1024 * 1024, files: 1, fields: 10, fieldSize: 1024 },
}).single('file');

/** Receives one document upload (field "file") into memory and turns size/format errors into form messages. */
function receiveFile(req, res, next) {
  upload(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return next(new ValidationError({ file: `The file is larger than ${config.documents.maxFileMb} MB.` }));
    return next(new ValidationError({ file: 'The file could not be read. Try again.' }));
  });
}

/** Sends a stored document so it opens in the browser's own viewer without running anything in HScale's origin. */
function sendDocument(res, { file, buffer, mimeType, fileName, download }) {
  res.set('Content-Type', mimeType);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${String(fileName).replace(/[^\w .()-]/g, '_')}"`);
  res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  if (buffer) res.send(buffer);
  else res.sendFile(file);
}

module.exports = { receiveFile, sendDocument };

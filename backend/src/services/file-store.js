'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const folderService = require('./document-folder.service');
const logger = require('../utils/logger');

/** Uploaded document files (patient and order documents), on the server's disk under DOCUMENTS_DIR. */

// Accepted types, identified by their first bytes as well as the browser-reported type.
const FILE_TYPES = {
  'application/pdf': { ext: '.pdf', magic: [[0x25, 0x50, 0x44, 0x46]] },
  'image/jpeg': { ext: '.jpg', magic: [[0xff, 0xd8, 0xff]] },
  'image/png': { ext: '.png', magic: [[0x89, 0x50, 0x4e, 0x47]] },
  'image/tiff': { ext: '.tif', magic: [[0x49, 0x49, 0x2a, 0x00], [0x4d, 0x4d, 0x00, 0x2a]] },
};

/** Resolves a stored path, refusing anything outside the documents folder (now or under an earlier setting). */
function safeResolve(stored, folders) {
  const full = path.resolve(stored);
  if (!folders.some((base) => full === base || full.startsWith(base + path.sep))) throw new Error(`Document path outside storage: ${stored}`);
  return full;
}

/** The declared MIME type when the file's first bytes match it, otherwise null. */
function detectType(buffer, declared) {
  const spec = FILE_TYPES[declared];
  if (!spec) return null;
  const head = buffer.subarray(0, 8);
  return spec.magic.some((sig) => sig.every((b, i) => head[i] === b)) ? declared : null;
}

/** Writes the buffer under <documents>/<...subdirs>/ with a random name and returns the stored path. */
async function save(subdirs, buffer, mime) {
  const dir = path.join((await folderService.documentFolders()).current, ...subdirs.map(String));
  await fs.promises.mkdir(dir, { recursive: true });
  const stored = path.join(dir, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${FILE_TYPES[mime].ext}`);
  await fs.promises.writeFile(stored, buffer, { flag: 'wx' });
  return stored;
}

async function remove(stored) {
  try {
    await fs.promises.unlink(safeResolve(stored, (await folderService.documentFolders()).all));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.error(`Could not remove document file ${stored}`, err);
  }
}

/** The readable full path, or null when the file is gone. */
async function readable(stored) {
  const full = safeResolve(stored, (await folderService.documentFolders()).all);
  try {
    await fs.promises.access(full, fs.constants.R_OK);
    return full;
  } catch {
    return null;
  }
}

module.exports = { FILE_TYPES, detectType, save, remove, readable, safeResolve };

'use strict';

/** Progress file shared by the updater (writes) and the application (reads), so the browser can show how far an update got. */

const fs = require('fs');
const path = require('path');

const ACTIVE = ['queued', 'checking', 'applying'];
const STALE_MS = 30 * 60 * 1000;

function workDirFor(root) {
  return path.join(path.dirname(root), `${path.basename(root)}_Updates`);
}

const statusFile = (root) => path.join(workDirFor(root), 'status.json');

function readStatus(root) {
  try {
    return JSON.parse(fs.readFileSync(statusFile(root), 'utf8'));
  } catch {
    return null;
  }
}

function writeStatus(root, phase, message = '', extra = {}) {
  fs.mkdirSync(workDirFor(root), { recursive: true });
  const prev = readStatus(root) || {};
  const now = new Date().toISOString();
  const startedAt = ACTIVE.includes(prev.phase) && ACTIVE.includes(phase) && prev.startedAt ? prev.startedAt : now;
  fs.writeFileSync(statusFile(root), JSON.stringify({ phase, message, startedAt, updatedAt: now, ...extra }, null, 2));
}

/** True while an update is queued or running and has reported recently; a dead run does not block a new one forever. */
function isActive(status, now = Date.now()) {
  return !!status && ACTIVE.includes(status.phase) && now - Date.parse(status.updatedAt) < STALE_MS;
}

module.exports = { workDirFor, statusFile, readStatus, writeStatus, isActive, ACTIVE };

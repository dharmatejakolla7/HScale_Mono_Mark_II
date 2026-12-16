'use strict';

const { spawnSync } = require('child_process');
const config = require('../config');
const { readStatus, writeStatus, isActive } = require('../../../tools/update-status');
const { HttpError } = require('../utils/http-errors');

const TASK_NAME = /^[\w .-]{1,60}$/.test(process.env.UPDATE_TASK_NAME || '') ? process.env.UPDATE_TASK_NAME : 'HScaleUpdate';

function taskInstalled() {
  return spawnSync('schtasks.exe', ['/query', '/tn', TASK_NAME], { windowsHide: true }).status === 0;
}

/** Asks Windows to run the update task. The service itself cannot update: it lacks the rights to stop itself and back up the database. */
function start() {
  if (isActive(readStatus(config.rootDir))) throw new HttpError(409, 'UPDATE_RUNNING', 'An update is already running.');
  if (!taskInstalled()) {
    throw new HttpError(409, 'UPDATE_TASK_MISSING', `The update task "${TASK_NAME}" is not installed. Run tools\\install-update-task.ps1 once from an elevated PowerShell.`);
  }
  writeStatus(config.rootDir, 'queued', 'Waiting for the update to start');
  const r = spawnSync('schtasks.exe', ['/run', '/tn', TASK_NAME], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    writeStatus(config.rootDir, 'failed', 'Windows could not start the update task.');
    throw new HttpError(500, 'UPDATE_START_FAILED', 'Windows could not start the update task.');
  }
}

function status() {
  return readStatus(config.rootDir) || { phase: 'idle', message: '' };
}

module.exports = { start, status, TASK_NAME };

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { workDirFor, readStatus, writeStatus, isActive } = require('../../tools/update-status');

const tmpRoot = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-st-')), 'Install');

test('work folder sits beside the install', () => {
  assert.strictEqual(workDirFor(path.join('C:', 'x', 'Live')), path.join('C:', 'x', 'Live_Updates'));
});

test('write then read keeps startedAt across active phases, resets it after a finished one', () => {
  const root = tmpRoot();
  assert.strictEqual(readStatus(root), null);
  writeStatus(root, 'queued', 'q');
  const first = readStatus(root);
  writeStatus(root, 'applying', 'a');
  assert.strictEqual(readStatus(root).startedAt, first.startedAt);
  writeStatus(root, 'done', 'd');
  assert.strictEqual(readStatus(root).phase, 'done');
});

test('isActive: running recently is active, finished or stale is not', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  assert.strictEqual(isActive({ phase: 'applying', updatedAt: '2026-12-16T11:55:00Z' }, now), true);
  assert.strictEqual(isActive({ phase: 'applying', updatedAt: '2026-12-16T10:00:00Z' }, now), false);
  assert.strictEqual(isActive({ phase: 'done', updatedAt: '2026-12-16T11:59:00Z' }, now), false);
  assert.strictEqual(isActive(null, now), false);
});

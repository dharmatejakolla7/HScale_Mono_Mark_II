'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { applyUpdate, rollbackSwap, pruneOld, recoverFromJournal } = require('../../tools/apply-update');

const ENTRIES = ['backend', 'VERSION.json', 'node_modules', 'newdir'];
const write = (p, c) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); };
const read = (p) => fs.readFileSync(p, 'utf8');

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-'));
  const root = path.join(base, 'live');
  const workDir = path.join(base, 'work');
  const src = path.join(workDir, 'staging', 'unpacked', 'rel');
  fs.mkdirSync(workDir, { recursive: true });
  write(path.join(root, 'backend', 'app.js'), 'OLD');
  write(path.join(root, 'VERSION.json'), 'OLD');
  write(path.join(root, 'node_modules', 'm.js'), 'OLD');
  write(path.join(root, '.env'), 'SECRET');
  write(path.join(root, 'storage', 'patient-documents', 'p.pdf'), 'PHI');
  write(path.join(src, 'backend', 'app.js'), 'NEW');
  write(path.join(src, 'VERSION.json'), 'NEW');
  write(path.join(src, 'node_modules', 'm.js'), 'NEW');
  write(path.join(src, 'newdir', 'x.txt'), 'NEW');
  write(path.join(src, '.env'), 'FROM-ARCHIVE');
  const calls = [];
  const failed = new Set();
  // A step fails the first time only, so the rollback's own calls (start, health) can succeed.
  const mk = (name, fail) => async () => { calls.push(name); if (fail === name && !failed.has(name)) { failed.add(name); throw new Error(`${name} broke`); } return name === 'backup' ? { file: 'b.bak' } : name === 'migrate' ? ['035.sql'] : undefined; };
  const deps = (fail) => ({
    stopService: mk('stop', fail), backup: mk('backup', fail), migrate: mk('migrate', fail),
    startService: mk('start', fail === 'health' ? null : fail), health: mk('health', fail),
    recordVersion: mk('record', fail), restoreDb: mk('restoreDb', fail),
  });
  return { root, workDir, src, calls, deps, run: (fail) => applyUpdate({ root, workDir, src, target: { sha: 'a' }, entries: ENTRIES, deps: deps(fail), log: () => {} }) };
}

test('successful update swaps code, keeps data and config, and records the old code', async () => {
  const f = fixture();
  const r = await f.run();
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(f.calls, ['stop', 'backup', 'migrate', 'start', 'health', 'record']);
  assert.strictEqual(read(path.join(f.root, 'backend', 'app.js')), 'NEW');
  assert.strictEqual(read(path.join(f.root, 'newdir', 'x.txt')), 'NEW');
  assert.strictEqual(read(path.join(f.root, '.env')), 'SECRET');
  assert.strictEqual(read(path.join(f.root, 'storage', 'patient-documents', 'p.pdf')), 'PHI');
  assert.strictEqual(read(path.join(f.workDir, `prev-${r.journal.stamp}`, 'backend', 'app.js')), 'OLD');
});

test('failed health check rolls back code and database and restarts the old version', async () => {
  const f = fixture();
  const r = await f.run('health');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.rolledBack, true);
  assert.strictEqual(read(path.join(f.root, 'backend', 'app.js')), 'OLD');
  assert.strictEqual(read(path.join(f.root, 'node_modules', 'm.js')), 'OLD');
  assert.ok(!fs.existsSync(path.join(f.root, 'newdir')), 'entry that did not exist before is removed');
  assert.ok(f.calls.includes('restoreDb'));
  assert.strictEqual(f.calls.filter((c) => c === 'start').length, 2, 'once for the new version, once after the rollback');
  assert.strictEqual(read(path.join(f.root, '.env')), 'SECRET');
});

test('failed migration rolls back and restores the database', async () => {
  const f = fixture();
  const r = await f.run('migrate');
  assert.strictEqual(r.rolledBack, true);
  assert.ok(f.calls.includes('restoreDb'));
  assert.strictEqual(read(path.join(f.root, 'VERSION.json')), 'OLD');
});

test('failed backup leaves the code alone and does not touch the database', async () => {
  const f = fixture();
  const r = await f.run('backup');
  assert.strictEqual(r.rolledBack, true);
  assert.ok(!f.calls.includes('restoreDb'));
  assert.strictEqual(read(path.join(f.root, 'backend', 'app.js')), 'OLD');
  assert.ok(f.calls.includes('start'), 'service is started again');
});

test('failed stop changes nothing and does not start anything', async () => {
  const f = fixture();
  const r = await f.run('stop');
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(f.calls, ['stop']);
  assert.strictEqual(read(path.join(f.root, 'backend', 'app.js')), 'OLD');
});

test('rollbackSwap copes with a crash between the two renames', () => {
  const f = fixture();
  const prevDir = path.join(f.workDir, 'prev-x');
  const failedDir = path.join(f.workDir, 'failed-x');
  fs.mkdirSync(prevDir);
  fs.renameSync(path.join(f.root, 'backend'), path.join(prevDir, 'backend')); // old moved aside, new never arrived
  rollbackSwap({ root: f.root, prevDir, failedDir, moves: [{ entry: 'backend', hadPrev: true }, { entry: 'VERSION.json', hadPrev: true }] });
  assert.strictEqual(read(path.join(f.root, 'backend', 'app.js')), 'OLD');
  assert.strictEqual(read(path.join(f.root, 'VERSION.json')), 'OLD', 'an entry never moved aside is left as it is');
});

test('recoverFromJournal undoes a half-done update and refuses when there is nothing to undo', async () => {
  const f = fixture();
  await assert.rejects(recoverFromJournal({ root: f.root, workDir: f.workDir, deps: f.deps(), log: () => {} }), /No update journal/);
  const r = await f.run('health');
  assert.strictEqual(r.rolledBack, true);
  await assert.rejects(recoverFromJournal({ root: f.root, workDir: f.workDir, deps: f.deps(), log: () => {} }), /already rolled back/);
});

test('pruneOld keeps only the newest folders of each kind', () => {
  const f = fixture();
  for (const n of ['prev-20260101-000000', 'prev-20260102-000000', 'prev-20260103-000000', 'failed-20260101-000000']) fs.mkdirSync(path.join(f.workDir, n));
  assert.deepStrictEqual(pruneOld(f.workDir, 2), ['prev-20260101-000000']);
  assert.ok(fs.existsSync(path.join(f.workDir, 'staging')), 'other folders are left alone');
});

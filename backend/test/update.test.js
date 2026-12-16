'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { resolveTarget, unsafeEntries, classifyEntries, scanRisky, missingRequired, parseScState, serviceId, swapEntries, carryOver, CODE_ALLOW } = require('../../tools/update');

const json = (body, status = 200) => async () => ({ ok: status === 200, status, json: async () => body });

test('resolveTarget picks the newest merged PR and ignores closed-unmerged ones', async () => {
  const prs = [
    { number: 9, title: 'unmerged', merged_at: null, merge_commit_sha: 'x9' },
    { number: 7, title: 'older', merged_at: '2026-01-01', merge_commit_sha: 'sha7' },
    { number: 8, title: 'newer', merged_at: '2026-01-02', merge_commit_sha: 'sha8' },
  ];
  const t = await resolveTarget({ repo: 'o/r', branch: 'main', fetchFn: json(prs) });
  assert.deepStrictEqual([t.sha, t.prNumber], ['sha8', 8]);
});

test('resolveTarget explains itself when nothing is merged, and pins --ref to a full sha', async () => {
  await assert.rejects(resolveTarget({ repo: 'o/r', branch: 'main', fetchFn: json([]) }), /No pull request has been merged/);
  const t = await resolveTarget({ repo: 'o/r', branch: 'main', ref: 'main', fetchFn: json({ sha: 'a'.repeat(40) }) });
  assert.strictEqual(t.sha, 'a'.repeat(40));
  await assert.rejects(resolveTarget({ repo: 'o/r', branch: 'main', fetchFn: json({}, 403) }), /403/);
});

test('unsafeEntries flags path traversal and absolute paths', () => {
  assert.deepStrictEqual(unsafeEntries(['r/a.js', 'r/../evil', '/etc/x', 'C:/x', 'r/b/c']), ['r/../evil', '/etc/x', 'C:/x']);
});

test('classifyEntries never lets secrets, data or dependencies through', () => {
  const { applied, ignored } = classifyEntries(['.env', 'certs', 'logs', 'storage', 'node_modules', 'backend', 'database', 'package.json', 'DatabaseUserForMirth.txt']);
  assert.deepStrictEqual(applied, ['backend', 'database', 'package.json']);
  assert.ok(['.env', 'certs', 'logs', 'storage', 'node_modules'].every((n) => ignored.includes(n) && !CODE_ALLOW.includes(n)));
});

test('scanRisky finds data-losing statements and stays quiet on safe ones', () => {
  assert.deepStrictEqual(scanRisky('ALTER TABLE t DROP COLUMN GuarantorName;'), ['DROP COLUMN']);
  assert.deepStrictEqual(scanRisky('DELETE FROM dbo.Patients;'), ['DELETE without WHERE']);
  assert.deepStrictEqual(scanRisky('DELETE FROM dbo.Patients WHERE Id = 1;'), []);
  assert.deepStrictEqual(scanRisky("IF COL_LENGTH('t','c') IS NULL ALTER TABLE t ADD c INT NULL;"), []);
});

test('missingRequired reports absent files', () => {
  assert.ok(missingRequired('C:\\definitely\\not\\here').includes('package.json'));
});

test('parseScState reads the state word, and null for a missing service', () => {
  assert.strictEqual(parseScState('SERVICE_NAME: x\r\n        STATE              : 4  RUNNING\r\n'), 'RUNNING');
  assert.strictEqual(parseScState('        STATE              : 1  STOPPED'), 'STOPPED');
  assert.strictEqual(parseScState('[SC] EnumQueryServicesStatus:OpenService FAILED 1060'), null);
});

test('serviceId is the lower-cased service name with .exe', () => {
  assert.strictEqual(serviceId({ SERVICE_NAME: 'HScaleExpress2' }), 'hscaleexpress2.exe');
  assert.strictEqual(serviceId({}), 'hscaleexpress.exe');
});

test('swapEntries leaves tools out and always brings node_modules', () => {
  assert.deepStrictEqual(swapEntries(['backend', 'tools', 'package.json']), ['backend', 'package.json', 'node_modules']);
});

test('carryOver brings the service executable and config but not logs, and skips what is missing', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-carry-'));
  const root = path.join(base, 'root');
  const src = path.join(base, 'src');
  fs.mkdirSync(path.join(root, 'backend', 'src', 'daemon'), { recursive: true });
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(root, '.env'), 'A=1');
  fs.writeFileSync(path.join(root, 'backend', 'src', 'daemon', 'svc.exe'), 'x');
  fs.writeFileSync(path.join(root, 'backend', 'src', 'daemon', 'svc.out.log'), 'log');
  assert.deepStrictEqual(carryOver(root, src), ['.env', 'backend/src/daemon']);
  assert.ok(fs.existsSync(path.join(src, 'backend', 'src', 'daemon', 'svc.exe')));
  assert.ok(!fs.existsSync(path.join(src, 'backend', 'src', 'daemon', 'svc.out.log')));
  assert.ok(!fs.existsSync(path.join(src, 'certs')));
});

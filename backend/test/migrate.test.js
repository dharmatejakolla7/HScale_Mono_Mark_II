'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checksum, listScripts, pickPending, settingsFromEnv } = require('../../database/migrate');

test('checksum ignores line endings', () => {
  assert.strictEqual(checksum('a\r\nb\r\n'), checksum('a\nb\n'));
  assert.notStrictEqual(checksum('a'), checksum('b'));
});

test('listScripts returns .sql files in name order and rejects unsafe names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
  fs.writeFileSync(path.join(dir, '002_b.sql'), 'B');
  fs.writeFileSync(path.join(dir, '001_a.sql'), 'A');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  assert.deepStrictEqual(listScripts(dir).map((f) => f.name), ['001_a.sql', '002_b.sql']);
  fs.writeFileSync(path.join(dir, "003_o'k.sql"), 'x');
  assert.throws(() => listScripts(dir), /not allowed/);
});

test('pickPending separates new scripts from edited applied ones', () => {
  const files = [
    { name: '001.sql', checksum: 'a' },
    { name: '002.sql', checksum: 'b2' },
    { name: '003.sql', checksum: 'c' },
  ];
  const { pending, changed } = pickPending(files, new Map([['001.sql', 'a'], ['002.sql', 'b']]));
  assert.deepStrictEqual(pending.map((f) => f.name), ['003.sql']);
  assert.deepStrictEqual(changed.map((f) => f.name), ['002.sql']);
});

test('settingsFromEnv applies defaults and rejects a database name that could inject SQL', () => {
  const s = settingsFromEnv({ DB_PASSWORD: 'x' });
  assert.strictEqual(s.dbName, 'HScale');
  assert.strictEqual(s.variables.RESET_ADMIN, '0');
  assert.strictEqual(settingsFromEnv({ DB_NAME: 'HscaleIns2' }, { resetAdmin: true }).variables.RESET_ADMIN, '1');
  assert.throws(() => settingsFromEnv({ DB_NAME: 'x]; DROP DATABASE y;--' }), /not allowed/);
});

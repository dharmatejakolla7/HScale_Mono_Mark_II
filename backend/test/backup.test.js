'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { backupFileName, pickToPrune, parseFileList, restore } = require('../../database/backup');

test('backupFileName is sortable and strips unsafe tag characters', () => {
  const d = new Date(2026, 11, 16, 9, 5, 7);
  assert.strictEqual(backupFileName('HscaleIns2', d), 'HscaleIns2_20261216-090507.bak');
  assert.strictEqual(backupFileName('HscaleIns2', d, 'pre-update 35!'), 'HscaleIns2_20261216-090507_preupdate35.bak');
});

test('pickToPrune removes the oldest beyond keep and ignores other databases', () => {
  const names = ['A_20260101-000000.bak', 'A_20260102-000000.bak', 'A_20260103-000000.bak', 'A_20260104-000000.bak', 'B_20250101-000000.bak', 'A_notes.txt'];
  assert.deepStrictEqual(pickToPrune(names, 'A', 3), ['A_20260101-000000.bak']);
  assert.deepStrictEqual(pickToPrune(names, 'A', 10), []);
});

test('parseFileList keeps data and log files only', () => {
  const lines = ['HscaleIns2|C:\\x\\a.mdf|D|1', 'HscaleIns2_log|C:\\x\\a.ldf|L|2', 'ftcat|C:\\x|F|3', 'garbage'];
  assert.deepStrictEqual(parseFileList(lines), [
    { logical: 'HscaleIns2', type: 'D' },
    { logical: 'HscaleIns2_log', type: 'L' },
  ]);
});

test('restore needs exactly one of --as or --replace and a safe name', () => {
  assert.throws(() => restore({ server: 's', dbName: 'A', file: 'f' }), /exactly one/);
  assert.throws(() => restore({ server: 's', dbName: 'A', file: 'f', asName: 'x', replace: true }), /exactly one/);
  assert.throws(() => restore({ server: 's', dbName: 'A', file: 'f', asName: 'x]; DROP' }), /not allowed/);
});

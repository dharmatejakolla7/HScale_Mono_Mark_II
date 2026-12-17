'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const privilegeRepo = require('../src/repositories/privilege.repository');
const privilegeService = require('../src/services/privilege.service');
const folders = require('../src/services/document-folder.service');
const fileStore = require('../src/services/file-store');

const sysAdmin = { id: 1, access: { systemAdmin: true, byHospital: {} } };
const hospitalAdmin = { id: 2, access: { systemAdmin: false, byHospital: { 5: ['PRIVILEGES_EDIT', 'USERS_EDIT', 'USERS_ACCESS', 'PATIENTS_ACCESS'] } } };
const catalog = ['PATIENTS_ACCESS', 'USERS_ACCESS', 'SETTINGS_ACCESS', 'SETTINGS_EDIT'].map((code) => ({ code, name: code, category: 'x', description: '' }));

test('migration 037 adds the settings privileges and tables without dropping anything', () => {
  const sqlText = fs.readFileSync(path.join(__dirname, '../../database/scripts/037_system_settings.sql'), 'utf8');
  for (const code of ['SETTINGS_ACCESS', 'SETTINGS_EDIT']) assert.match(sqlText, new RegExp(`'${code}'`));
  assert.match(sqlText, /CREATE TABLE dbo\.SystemSettings\b/);
  assert.match(sqlText, /CREATE TABLE dbo\.SystemSettingHistory\b/);
  assert.match(sqlText, /RoleCode = N'ADMIN'/);
  assert.doesNotMatch(sqlText, /\bDROP\b|\bDELETE\b|ALTER TABLE/i);
});

test('only system administrators see the settings privileges in the catalog', async () => {
  const original = privilegeRepo.listPrivileges;
  privilegeRepo.listPrivileges = async () => catalog;
  try {
    assert.deepStrictEqual((await privilegeService.listVisiblePrivileges(sysAdmin)).map((p) => p.code), catalog.map((p) => p.code));
    assert.deepStrictEqual((await privilegeService.listVisiblePrivileges(hospitalAdmin)).map((p) => p.code), ['PATIENTS_ACCESS', 'USERS_ACCESS']);
  } finally {
    privilegeRepo.listPrivileges = original;
  }
});

test('a hospital administrator cannot add the settings privileges to a role, and does not remove ones already there', async () => {
  const originalList = privilegeRepo.listPrivileges;
  const originalRole = privilegeRepo.getRolePrivileges;
  privilegeRepo.listPrivileges = async () => catalog;
  privilegeRepo.getRolePrivileges = async () => ['PATIENTS_ACCESS', 'SETTINGS_ACCESS'];
  try {
    const role = { id: 9, code: 'CUSTOM', hospitalId: 5 };
    await assert.rejects(privilegeService.prepareRolePrivileges(role, ['PATIENTS_ACCESS', 'SETTINGS_ACCESS', 'SETTINGS_EDIT'], hospitalAdmin), (e) => e.status === 403);
    // The editor never saw SETTINGS_ACCESS, so saving the visible list unchanged is "no change"...
    assert.strictEqual(await privilegeService.prepareRolePrivileges(role, ['PATIENTS_ACCESS'], hospitalAdmin), null);
    // ...and a real change keeps it.
    assert.deepStrictEqual(await privilegeService.prepareRolePrivileges(role, ['PATIENTS_ACCESS', 'USERS_ACCESS'], hospitalAdmin), ['PATIENTS_ACCESS', 'SETTINGS_ACCESS', 'USERS_ACCESS']);
    // A system administrator may change them.
    assert.deepStrictEqual(await privilegeService.prepareRolePrivileges(role, ['PATIENTS_ACCESS'], sysAdmin), ['PATIENTS_ACCESS']);
  } finally {
    privilegeRepo.listPrivileges = originalList;
    privilegeRepo.getRolePrivileges = originalRole;
  }
});

test('the documents folder must be a full, writable path and leaves nothing behind', async () => {
  const bad = (value) => assert.rejects(folders.checkFolder(value), (e) => e.status === 400 && Boolean(e.fields.path));
  await bad('relative\\folder');
  await bad('C:\\');
  await bad('D:\\bad|name');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-docs-'));
  const target = path.join(base, 'new', 'folder');
  assert.strictEqual(await folders.checkFolder(`  ${target}  `), target);
  assert.deepStrictEqual(fs.readdirSync(target), []);
  fs.rmSync(base, { recursive: true, force: true });
});

test('document paths are accepted under the current or an earlier folder, never elsewhere', () => {
  const current = path.resolve('D:\\Docs\\new');
  const earlier = path.resolve('C:\\Docs\\old');
  const folders = [current, earlier];
  assert.strictEqual(fileStore.safeResolve(path.join(current, '5', 'a.pdf'), folders), path.join(current, '5', 'a.pdf'));
  assert.strictEqual(fileStore.safeResolve(path.join(earlier, 'b.pdf'), folders), path.join(earlier, 'b.pdf'));
  assert.throws(() => fileStore.safeResolve(path.resolve('D:\\Docs\\newer\\c.pdf'), folders), /outside storage/);
  assert.throws(() => fileStore.safeResolve(path.join(current, '..', 'x.pdf'), folders), /outside storage/);
});

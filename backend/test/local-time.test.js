'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const T = require('../../frontend/public/js/time');
const { serverTimeZone, toServerIso } = require('../src/utils/server-time');

const migration = fs.readFileSync(path.join(__dirname, '../../database/scripts/040_local_time_offset.sql'), 'utf8');

test('formats an instant in the server zone, whatever the browser zone is', () => {
  T.setZone('Asia/Kolkata');
  assert.match(T.formatDateTime('2026-12-18T10:00:00Z'), /3:30\s?PM/);
  T.setZone('America/New_York');
  assert.match(T.formatDateTime('2026-12-18T10:00:00Z'), /5:00\s?AM/);
});

test('datetime-local conversion round-trips through the server zone', () => {
  T.setZone('Asia/Kolkata');
  assert.strictEqual(T.toInput('2026-12-18T10:00:00Z'), '2026-12-18T15:30');
  assert.strictEqual(T.fromInput('2026-12-18T15:30'), '2026-12-18T10:00:00.000Z');
  T.setZone('America/New_York');
  assert.strictEqual(T.fromInput('2026-07-01T09:00'), '2026-07-01T13:00:00.000Z');
  assert.strictEqual(T.toInput('2026-07-01T13:00:00Z'), '2026-07-01T09:00');
});

test('the day before a daylight-saving change still converts to the right instant', () => {
  T.setZone('America/New_York');
  assert.strictEqual(T.fromInput('2026-03-08T01:30'), '2026-03-08T06:30:00.000Z');
  assert.strictEqual(T.fromInput('2026-03-08T12:00'), '2026-03-08T16:00:00.000Z');
});

test('empty or malformed input gives no instant', () => {
  assert.strictEqual(T.toInput(''), '');
  assert.strictEqual(T.toInput('not a date'), '');
  assert.strictEqual(T.fromInput(''), null);
  assert.strictEqual(T.fromInput('nonsense'), null);
});

test('an unknown zone falls back to the browser zone', () => {
  T.setZone('Mars/Olympus');
  assert.strictEqual(T.getZone(), Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test('the server reports a valid IANA zone', () => {
  assert.doesNotThrow(() => new Intl.DateTimeFormat('en-US', { timeZone: serverTimeZone() }));
});

test('migration 040 is ASCII, LF, BOM-free and idempotent', () => {
  assert.ok(!migration.includes('\r'));
  assert.ok(!/[^\x00-\x7F]/.test(migration));
  assert.match(migration, /system_type_id = TYPE_ID\(N'datetime2'\)/);
  assert.match(migration, /BEGIN TRANSACTION/);
  assert.match(migration, /SET NOCOUNT ON;\r?\nUSE \[\$\(DB_NAME\)\];/);
});

test('toServerIso gives the offset that applies at that instant', () => {
  assert.strictEqual(toServerIso('2026-12-18T10:00:00Z', 'Asia/Kolkata'), '2026-12-18T15:30:00+05:30');
  assert.strictEqual(toServerIso('2026-07-01T13:00:00Z', 'America/New_York'), '2026-07-01T09:00:00-04:00');
  assert.strictEqual(toServerIso('2026-12-18T05:00:00Z', 'America/New_York'), '2026-12-18T00:00:00-05:00');
  assert.strictEqual(toServerIso('2026-12-18T00:00:00Z', 'UTC'), '2026-12-18T00:00:00+00:00');
  assert.strictEqual(toServerIso('garbage'), null);
});

test('migration 040 converts the event queue, audit and business columns', () => {
  for (const col of ["N'EVENT_QUEUE', N'EVENT_TIME'", "N'StudyAuditLog', N'EventAt'", "N'PatientAuditLog', N'EventAt'", "N'Orders', N'UpdatedAt'", "N'Users', N'LastLoginAt'"]) {
    assert.ok(migration.includes(col), col);
  }
  for (const col of ["N'Orders', N'OrderDateTime'", "N'Orders', N'StudyDateTime'", "N'OrderResults', N'ResultDateTime'", "N'Visits', N'VisitDateTime'", "N'SystemVersion', N'LastAppliedAt'", "N'SchemaMigrations', N'AppliedAt'"]) {
    assert.ok(migration.includes(col), col);
  }
  assert.match(migration, /DEFAULT SYSDATETIMEOFFSET\(\)/);
  assert.match(migration, /usp_OrderResults_Receive[\s\S]*SWITCHOFFSET\(@ResultDateTime, DATENAME\(TZOFFSET/);
});

test('migration 040 rebuilds every index that reads a converted column', () => {
  for (const ix of ['IX_Orders_Hospital_OrderDateTime', 'IX_OrderResults_Order', 'IX_Visits_Patient', 'IX_LoginAudit_UserId_AttemptedAt', 'IX_PatientDocuments_Patient', 'IX_PatientAuditLog_Patient', 'IX_StudyAuditLog_Order', 'IX_OrderDocuments_Order', 'IX_SystemSettingHistory_Key']) {
    assert.ok(migration.includes(`DROP INDEX ${ix}`), `drop ${ix}`);
    assert.ok(migration.includes(`CREATE INDEX ${ix}`), `create ${ix}`);
  }
});

test('the app no longer stamps audit times in UTC', () => {
  const dir = path.join(__dirname, '../src/repositories');
  for (const f of fs.readdirSync(dir)) {
    assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes('SYSUTCDATETIME'), f);
  }
});

test('migration 041 re-patches the time-stamping modules, ASCII/LF and without 040 CREATE lookup limits', () => {
  const m41 = fs.readFileSync(path.join(__dirname, '../../database/scripts/041_local_time_modules.sql'), 'utf8');
  assert.ok(!/[^\x00-\x7F]/.test(m41), 'ASCII only');
  assert.ok(!m41.includes('\r'), 'LF line endings');
  for (const name of ['usp_OrderResults_Receive', 'usp_Visits_Open', 'TR_OrderProviders_Fill', 'TR_Users_SyncOrderProviders', 'TR_OrderDocuments_Events']) {
    assert.ok(m41.includes(`dbo.${name}`), name);
  }
  assert.ok(/LIKE N'PROC%'/.test(m41) && /LIKE N'TRIGGER%'/.test(m41), 'finds CREATE followed by PROC/TRIGGER');
  assert.ok(m41.includes('RAISERROR'), 'fails loudly when no CREATE is found');
});

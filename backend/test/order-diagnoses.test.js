'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const orders = require('../src/repositories/order.repository');
const directory = require('../src/repositories/directory.repository');
const service = require('../src/services/order.service');

const actor = { id: 7, access: { systemAdmin: true, byHospital: {} } };
const lists = {
  statuses: [{ id: 1, isActive: true }],
  priorities: [{ id: 1, isActive: true }],
  procedures: [],
  diagnoses: [
    { id: 11, code: 'A01', description: 'One', isActive: true },
    { id: 12, code: 'B02', description: 'Two', isActive: true },
    { id: 13, code: 'C03', description: 'Three', isActive: true },
    { id: 14, code: 'X99', description: 'Retired', isActive: false },
  ],
  imagingCenters: [],
};
const base = { hospitalId: 1, internalPatientId: 5, orderStatusId: 1, orderPriorityId: 1, orderDateTime: '2026-01-01T10:00:00Z', visitDescription: 'v' };

function stub(current) {
  const calls = {};
  orders.getOrderLists = async () => lists;
  orders.patientHospitalIds = async () => [1];
  orders.getOrder = async (id) => (calls.created ? { id, accessionNumber: 'A1', patientName: 'P', visit: null } : current);
  orders.createOrder = async (...args) => {
    calls.created = args;
    return 99;
  };
  orders.updateOrder = async (...args) => {
    calls.updated = args;
    return 'abcdabcdabcdabcd';
  };
  directory.listHospitals = async () => [{ id: 1, name: 'H', isActive: true }];
  return calls;
}

const existing = (ids) => ({
  id: 1,
  hospitalId: 1,
  internalPatientId: 5,
  version: '0123456789abcdef',
  diagnosisCodeId: ids[0] ?? null,
  diagnoses: ids.map((id) => lists.diagnoses.find((d) => d.id === id)),
  visit: null,
});

test('create keeps the order of the chosen diagnoses and mirrors the first onto the order', async () => {
  const calls = stub();
  await service.create(actor, { ...base, diagnosisCodeIds: [12, 11] });
  const [, , values, , , , diagnoses] = calls.created;
  assert.deepStrictEqual(diagnoses, [12, 11]);
  assert.strictEqual(values.diagnosisCodeId, 12);
});

test('create drops duplicates and blanks, and accepts none', async () => {
  let calls = stub();
  await service.create(actor, { ...base, diagnosisCodeIds: [11, '11', null, ''] });
  assert.deepStrictEqual(calls.created[6], [11]);
  calls = stub();
  await service.create(actor, { ...base, diagnosisCodeIds: [] });
  assert.deepStrictEqual(calls.created[6], []);
  assert.strictEqual(calls.created[2].diagnosisCodeId, null);
});

test('an older client sending one diagnosisCodeId still works', async () => {
  const calls = stub();
  await service.create(actor, { ...base, diagnosisCodeId: 13 });
  assert.deepStrictEqual(calls.created[6], [13]);
  assert.strictEqual(calls.created[2].diagnosisCodeId, 13);
});

test('create rejects a code that is not the hospital\'s, an inactive one, junk and too many', async () => {
  stub();
  for (const bad of [[999], [14], ['abc'], 'x', Array.from({ length: 11 }, (_, i) => i + 1)]) {
    await assert.rejects(() => service.create(actor, { ...base, diagnosisCodeIds: bad }), (e) => Boolean(e.fields?.diagnosisCodeIds), JSON.stringify(bad));
  }
});

test('update writes the list only when it changed and mirrors the new primary', async () => {
  let calls = stub(existing([11, 12]));
  await service.update(actor, 1, { version: '0123456789abcdef', changes: { diagnosisCodeIds: [12, 11] } });
  const [, changed, , , , , diagnoses, hospitalId] = calls.updated;
  assert.deepStrictEqual(diagnoses, [12, 11]);
  assert.strictEqual(changed.diagnosisCodeId, 12);
  assert.strictEqual(hospitalId, 1);

  calls = stub(existing([11, 12]));
  const res = await service.update(actor, 1, { version: '0123456789abcdef', changes: { diagnosisCodeIds: [11, 12] } });
  assert.strictEqual(res.unchanged, true);
  assert.strictEqual(calls.updated, undefined);
});

test('adding a diagnosis keeps the primary and clearing them clears the order column', async () => {
  let calls = stub(existing([11]));
  await service.update(actor, 1, { version: '0123456789abcdef', changes: { diagnosisCodeIds: [11, 13] } });
  assert.deepStrictEqual(calls.updated[6], [11, 13]);
  assert.strictEqual('diagnosisCodeId' in calls.updated[1], false);

  calls = stub(existing([11, 13]));
  await service.update(actor, 1, { version: '0123456789abcdef', changes: { diagnosisCodeIds: [] } });
  assert.deepStrictEqual(calls.updated[6], []);
  assert.strictEqual(calls.updated[1].diagnosisCodeId, null);
});

test('an inactive diagnosis the order already has can stay', async () => {
  const calls = stub(existing([14]));
  await service.update(actor, 1, { version: '0123456789abcdef', changes: { diagnosisCodeIds: [14, 11] } });
  assert.deepStrictEqual(calls.updated[6], [14, 11]);
});

test('migration 039 is idempotent, scoped to the hospital and backfills the primary', () => {
  const sqlText = fs.readFileSync(path.join(__dirname, '../../database/scripts/039_order_diagnoses.sql'), 'utf8');
  assert.match(sqlText, /USE \[\$\(DB_NAME\)\]/);
  assert.match(sqlText, /OBJECT_ID\(N'dbo\.OrderDiagnoses'/);
  assert.match(sqlText, /FOREIGN KEY \(HospitalId, DiagnosisCodeId\) REFERENCES dbo\.DiagnosisCodes/);
  assert.match(sqlText, /UNIQUE \(InternalOrderId, DiagnosisCodeId\)/);
  assert.match(sqlText, /WHERE o\.DiagnosisCodeId IS NOT NULL\s+AND NOT EXISTS/);
  assert.match(sqlText, /GRANT SELECT, INSERT, UPDATE, DELETE ON dbo\.OrderDiagnoses TO \[\$\(APP_LOGIN\)\]/);
  assert.ok(!sqlText.includes('\r'), 'LF line endings');
  assert.ok(!/[^\x00-\x7f]/.test(sqlText), 'ASCII only');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { PATIENT_COLUMNS } = require('../src/repositories/patient.repository');

const scriptsDir = path.join(__dirname, '..', '..', 'database', 'scripts');
const read = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8');

// Every column the application writes must be created by a migration.
test('each patient column is created by the patients or contact-names migration', () => {
  const sqlText = `${read('016_patients.sql')}\n${read('035_patient_contact_names.sql')}`;
  const missing = Object.values(PATIENT_COLUMNS)
    .map((c) => c.column)
    .filter((column) => !new RegExp(`\\b${column}\\b`).test(sqlText));
  assert.deepStrictEqual(missing, []);
});

test('guarantor and emergency contact carry separate name parts and a country', () => {
  for (const owner of ['guarantor', 'emergencyContact']) {
    for (const part of ['Prefix', 'FirstName', 'MiddleName', 'LastName', 'Suffix', 'Country']) {
      assert.ok(PATIENT_COLUMNS[`${owner}${part}`], `${owner}${part}`);
    }
  }
  assert.strictEqual(PATIENT_COLUMNS.guarantorName, undefined);
  assert.strictEqual(PATIENT_COLUMNS.emergencyContactName, undefined);
});

test('the contact-names migration only adds columns', () => {
  assert.doesNotMatch(read('035_patient_contact_names.sql'), /DROP\s+COLUMN|ALTER\s+COLUMN/i);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

const PARTS = ['Prefix', 'FirstName', 'MiddleName', 'LastName', 'Suffix', 'AddressLine1', 'City', 'StateProvince', 'PostalCode', 'Country'];

test('the subscriber migration adds every name and address column and only adds', () => {
  const migration = read('database', 'scripts', '036_insurance_subscriber_details.sql');
  for (const part of PARTS) assert.match(migration, new RegExp(`ADD Subscriber${part}\\b`), part);
  assert.doesNotMatch(migration, /DROP\s+COLUMN|ALTER\s+COLUMN/i);
});

test('the repository reads, inserts and updates each subscriber column, and no longer the single name', () => {
  const repo = read('backend', 'src', 'repositories', 'patient.repository.js');
  for (const part of PARTS) {
    assert.match(repo, new RegExp(`pi\\.Subscriber${part}\\b`), `select ${part}`);
    assert.match(repo, new RegExp(`Subscriber${part} = j\\.Subscriber${part}\\b`), `update ${part}`);
    assert.match(repo, new RegExp(`j\\.Subscriber${part}\\b`), `insert ${part}`);
    assert.match(repo, new RegExp(`'\\$\\.subscriber${part}'`), `json ${part}`);
  }
  assert.doesNotMatch(repo, /SubscriberName/);
});

test('the service accepts each subscriber field', () => {
  const service = read('backend', 'src', 'services', 'patient.service.js');
  for (const part of PARTS) assert.match(service, new RegExp(`f\\.text\\('subscriber${part}'`), part);
  assert.doesNotMatch(service, /subscriberName/);
});

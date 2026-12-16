'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/config');
const versions = require('../src/repositories/version.repository');
const svc = require('../src/services/update-check.service');

const pr = (number, title = `PR ${number}`) => ({ number, title, url: `https://github.com/o/r/pull/${number}`, mergedAt: '2026-12-01T00:00:00Z' });

test('pendingAfter keeps only newer PRs, newest first', () => {
  const out = svc.pendingAfter([pr(2), pr(5), pr(3)], 2);
  assert.deepEqual(out.map((p) => p.number), [5, 3]);
});

test('findDrift: agreeing, differing, missing row and missing file', () => {
  const same = { prNumber: 0, commitSha: null };
  assert.equal(svc.findDrift(same, { ...same }), null);
  assert.match(svc.findDrift(same, { prNumber: 4, commitSha: null }).reason, /differs/);
  assert.match(svc.findDrift(null, same).reason, /no row/);
  assert.match(svc.findDrift(same, null).reason, /VERSION\.json/);
});

test('buildStatus: non-admin gets no details and no update button', () => {
  const s = svc.buildStatus({ username: 'nurse1', pending: [pr(7)], truncated: false, drift: { reason: 'x' }, checkedAt: 1 });
  assert.deepEqual(s, { available: true, count: 1, canUpdate: false });
});

test('buildStatus: HSCALEADMIN gets the list capped at 10, the button and drift', () => {
  const pending = Array.from({ length: 12 }, (_, i) => pr(12 - i));
  const s = svc.buildStatus({ username: 'HSCALEADMIN', pending, truncated: false, drift: { reason: 'x' }, checkedAt: 1 });
  assert.equal(s.count, 12);
  assert.equal(s.canUpdate, true);
  assert.equal(s.changes.length, 10);
  assert.deepEqual(s.drift, { reason: 'x' });
});

test('buildStatus: nothing pending is not available', () => {
  assert.equal(svc.buildStatus({ username: 'HSCALEADMIN', pending: [], truncated: false, drift: null, checkedAt: 0 }).available, false);
});

test('sign-in check calls GitHub once per cache window and getStatus filters by the stored version', async () => {
  config.updates.simulate = 0; // a developer's .env may enable the simulation
  let calls = 0;
  const realFetch = global.fetch;
  global.fetch = async () => {
    calls++;
    const body = [
      { number: 3, title: 'Fix', html_url: 'https://github.com/o/r/pull/3', merged_at: '2026-12-02T00:00:00Z' },
      { number: 2, title: 'Closed, not merged', html_url: 'https://github.com/o/r/pull/2', merged_at: null },
      { number: 1, title: 'Feature', html_url: 'https://evil.example/x', merged_at: '2026-12-01T00:00:00Z' },
    ];
    return { ok: true, status: 200, json: async () => body };
  };
  const realGet = versions.getVersion;
  versions.getVersion = async () => ({ prNumber: 0, commitSha: null, appliedAt: null });
  try {
    svc.checkOnLogin();
    svc.checkOnLogin();
    const admin = await svc.getStatus({ username: 'HSCALEADMIN' });
    svc.checkOnLogin();
    await svc.getStatus({ username: 'HSCALEADMIN' });
    assert.equal(calls, 1);
    assert.deepEqual(admin.changes.map((c) => c.number), [3, 1]);
    assert.equal(admin.changes[1].url, null, 'links outside github.com are dropped');

    versions.getVersion = async () => ({ prNumber: 3, commitSha: null, appliedAt: null });
    assert.equal((await svc.getStatus({ username: 'nurse1' })).available, false);
  } finally {
    global.fetch = realFetch;
    versions.getVersion = realGet;
  }
});

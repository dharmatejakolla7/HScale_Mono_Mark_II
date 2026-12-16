'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');
const versions = require('../repositories/version.repository');

const ADMIN_USERNAME = 'HSCALEADMIN';
const PAGE_SIZE = 100;
const MAX_PAGES = 3;
const MAX_LISTED = 10;
const FETCH_TIMEOUT_MS = 5000;
const FAILURE_RETRY_MS = 2 * 60 * 1000;
// How long the page that loads right after sign-in waits for a check that is still running.
const WAIT_FOR_CHECK_MS = 4000;

// Merged PRs from the last GitHub check; shared by every user until it expires.
let cache = { checkedAt: 0, ok: false, prs: [], truncated: false };
let inflight = null;

function readVersionFile() {
  try {
    const file = JSON.parse(fs.readFileSync(path.join(config.rootDir, 'VERSION.json'), 'utf8'));
    return {
      prNumber: Number.isInteger(file.lastAppliedPrNumber) ? file.lastAppliedPrNumber : 0,
      commitSha: file.lastAppliedCommitSha ? String(file.lastAppliedCommitSha).toLowerCase() : null,
    };
  } catch {
    return null;
  }
}

/** Describes the disagreement between dbo.SystemVersion and VERSION.json, or null when they agree. */
function findDrift(table, file) {
  if (!table) return { reason: 'dbo.SystemVersion has no row.' };
  if (!file) return { reason: 'VERSION.json is missing or unreadable.' };
  if (table.prNumber !== file.prNumber || table.commitSha !== file.commitSha) {
    return {
      reason: 'The version recorded in the database differs from VERSION.json in the code.',
      database: { prNumber: table.prNumber, commitSha: table.commitSha },
      code: { prNumber: file.prNumber, commitSha: file.commitSha },
    };
  }
  return null;
}

/** Merged PRs newer than the last applied one, newest first. */
function pendingAfter(prs, lastAppliedPrNumber) {
  return prs.filter((pr) => pr.number > lastAppliedPrNumber).sort((a, b) => b.number - a.number);
}

function toChange(pr) {
  return { number: pr.number, title: pr.title, url: pr.url, mergedAt: pr.mergedAt };
}

/** The status for one user. Only HSCALEADMIN gets the change list, the update button and drift warnings. */
function buildStatus({ username, pending, truncated, drift, checkedAt }) {
  const status = { available: pending.length > 0, count: pending.length, canUpdate: false };
  if (username !== ADMIN_USERNAME) return status;
  return {
    ...status,
    canUpdate: true,
    truncated,
    checkedAt: checkedAt ? new Date(checkedAt) : null,
    changes: pending.slice(0, MAX_LISTED).map(toChange),
    drift,
  };
}

function simulatedPrs(count) {
  return Array.from({ length: count }, (_, i) => ({
    number: i + 1,
    title: `Simulated change ${i + 1} (UPDATE_CHECK_SIMULATE)`,
    url: `https://github.com/${config.updates.repo}/pulls`,
    mergedAt: new Date().toISOString(),
  }));
}

async function fetchMergedPrs() {
  const { repo, branch } = config.updates;
  const prs = [];
  let lastPageSize = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url =
      `https://api.github.com/repos/${repo}/pulls?state=closed&base=${encodeURIComponent(branch)}` +
      `&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'HScale-update-check', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error('Unexpected GitHub response');
    lastPageSize = batch.length;
    for (const pr of batch) {
      if (!pr.merged_at || !Number.isInteger(pr.number)) continue;
      const link = typeof pr.html_url === 'string' && pr.html_url.startsWith('https://github.com/') ? pr.html_url : null;
      prs.push({ number: pr.number, title: String(pr.title || '').slice(0, 200), url: link, mergedAt: pr.merged_at });
    }
    if (batch.length < PAGE_SIZE) break;
  }
  return { prs, truncated: lastPageSize === PAGE_SIZE };
}

async function runCheck() {
  try {
    const { prs, truncated } = config.updates.simulate
      ? { prs: simulatedPrs(config.updates.simulate), truncated: false }
      : await fetchMergedPrs();
    cache = { checkedAt: Date.now(), ok: true, prs, truncated };
  } catch (err) {
    // Keep the previous list; a failed check never blocks sign-in or hides an earlier result.
    cache = { ...cache, checkedAt: Date.now(), ok: false };
    logger.warn(`Update check against GitHub failed: ${err.message}`);
  }
}

function cacheIsFresh() {
  const ttl = cache.ok ? config.updates.cacheMinutes * 60 * 1000 : FAILURE_RETRY_MS;
  return cache.checkedAt > 0 && Date.now() - cache.checkedAt < ttl;
}

/** Called when a user signs in: starts a GitHub check unless one is running or the last result is still fresh. */
function checkOnLogin() {
  if (inflight || cacheIsFresh()) return;
  inflight = runCheck().finally(() => {
    inflight = null;
  });
}

async function waitForRunningCheck() {
  if (!inflight) return;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, WAIT_FOR_CHECK_MS);
  });
  await Promise.race([inflight, timeout]);
  clearTimeout(timer);
}

async function getStatus(user) {
  await waitForRunningCheck();
  let table = null;
  try {
    table = await versions.getVersion();
  } catch (err) {
    logger.warn(`Could not read dbo.SystemVersion: ${err.message}`);
    return buildStatus({ username: '', pending: [], truncated: false, drift: null, checkedAt: 0 });
  }
  const pending = pendingAfter(cache.prs, table ? table.prNumber : 0);
  return buildStatus({
    username: user.username,
    pending,
    truncated: cache.truncated,
    drift: findDrift(table, readVersionFile()),
    checkedAt: cache.checkedAt,
  });
}

/** At startup: logs when the database version and VERSION.json disagree. */
async function logDriftAtStartup() {
  try {
    const drift = findDrift(await versions.getVersion(), readVersionFile());
    if (drift) logger.warn(`Version mismatch: ${drift.reason} ${JSON.stringify({ database: drift.database, code: drift.code })}`);
  } catch (err) {
    logger.warn(`Version check skipped: ${err.message}`);
  }
}

module.exports = { checkOnLogin, getStatus, logDriftAtStartup, findDrift, pendingAfter, buildStatus };

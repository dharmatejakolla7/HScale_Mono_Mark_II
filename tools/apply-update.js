'use strict';

/**
 * Swap and rollback for an update. The slow or privileged steps (service, backup, migrations, health check) are
 * passed in as `deps`, so every failure path can be tested against a temporary folder.
 *
 * Order: stop service -> back up database -> swap code -> run migrations -> start -> health check -> record version.
 * Any failure after the service stops puts the old code back, restores the database backup if migrations had
 * started, and starts the old version again. The service is stopped before the backup, so nothing can be written
 * between the backup and the swap.
 */

const fs = require('fs');
const path = require('path');

const KEEP_PREV = 2;

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Moves each current entry into prevDir, then the staged one into place. Records every step in the journal first,
// so a crash half-way can still be undone from journal.json.
function swapIn({ root, src, entries, prevDir, journal, save }) {
  fs.mkdirSync(prevDir, { recursive: true });
  for (const e of entries) {
    const from = path.join(src, e);
    if (!fs.existsSync(from)) continue;
    const cur = path.join(root, e);
    const hadPrev = fs.existsSync(cur);
    journal.moves.push({ entry: e, hadPrev });
    save();
    if (hadPrev) fs.renameSync(cur, path.join(prevDir, e));
    fs.renameSync(from, cur);
  }
}

// Undoes swapIn, newest move first. Safe to run when only part of the swap happened.
function rollbackSwap({ root, prevDir, failedDir, moves }) {
  fs.mkdirSync(failedDir, { recursive: true });
  for (const { entry, hadPrev } of [...moves].reverse()) {
    const cur = path.join(root, entry);
    const prev = path.join(prevDir, entry);
    if (hadPrev && !fs.existsSync(prev)) continue; // never moved aside, so the current one is still the old one
    if (fs.existsSync(cur)) fs.renameSync(cur, path.join(failedDir, entry)); // keep the rejected copy for inspection
    if (hadPrev) fs.renameSync(prev, cur);
  }
}

function pruneOld(workDir, keep = KEEP_PREV) {
  const dirs = fs.readdirSync(workDir).filter((n) => /^(prev|failed)-\d{8}-\d{6}$/.test(n)).sort();
  const removed = [];
  for (const kind of ['prev', 'failed']) {
    for (const n of dirs.filter((d) => d.startsWith(`${kind}-`)).slice(0, -keep)) {
      fs.rmSync(path.join(workDir, n), { recursive: true, force: true });
      removed.push(n);
    }
  }
  return removed;
}

async function rollbackAll({ root, workDir, journal, deps, log, save }) {
  const problems = [];
  const prevDir = path.join(workDir, `prev-${journal.stamp}`);
  const failedDir = path.join(workDir, `failed-${journal.stamp}`);
  const attempt = async (what, fn) => {
    try { await fn(); } catch (e) { problems.push(`${what}: ${e.message}`); log(`  PROBLEM ${what}: ${e.message}`); }
  };
  await attempt('stopping the service', () => deps.stopService());
  await attempt('restoring the previous code', () => rollbackSwap({ root, prevDir, failedDir, moves: journal.moves }));
  if (journal.migrationStarted && journal.backupFile) {
    log('  Restoring the database backup');
    await attempt('restoring the database', () => deps.restoreDb(journal.backupFile));
  }
  await attempt('starting the previous version', async () => { await deps.startService(); await deps.health(); });
  journal.state = problems.length ? 'rollback-incomplete' : 'rolled-back';
  journal.problems = problems;
  save();
  return problems;
}

async function applyUpdate({ root, workDir, src, target, entries, deps, log = console.log, now = new Date() }) {
  const journal = { stamp: stamp(now), target, state: 'starting', moves: [], migrationStarted: false, backupFile: null };
  const journalPath = path.join(workDir, 'journal.json');
  const save = () => fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  const prevDir = path.join(workDir, `prev-${journal.stamp}`);
  save();

  try {
    log('  Stopping the service');
    await deps.stopService();
  } catch (err) {
    journal.state = 'aborted';
    save();
    return { ok: false, rolledBack: true, error: err.message, problems: [], journal };
  }

  try {
    log('  Backing up the database');
    journal.backupFile = (await deps.backup()).file;
    save();
    log('  Swapping in the new code');
    swapIn({ root, src, entries, prevDir, journal, save });
    journal.state = 'swapped';
    log('  Running database migrations');
    journal.migrationStarted = true;
    save();
    journal.migrated = await deps.migrate();
    log('  Starting the service');
    await deps.startService();
    await deps.health();
    await deps.recordVersion(target);
    journal.state = 'done';
    save();
    journal.pruned = pruneOld(workDir);
    return { ok: true, rolledBack: false, error: null, problems: [], journal };
  } catch (err) {
    log(`  FAILED: ${err.message}. Rolling back.`);
    journal.state = 'failing';
    journal.error = err.message;
    save();
    const problems = await rollbackAll({ root, workDir, journal, deps, log, save });
    return { ok: false, rolledBack: problems.length === 0, error: err.message, problems, journal };
  }
}

// For a crash or a manual rollback: undo whatever journal.json says was done.
async function recoverFromJournal({ root, workDir, deps, log = console.log }) {
  const journalPath = path.join(workDir, 'journal.json');
  if (!fs.existsSync(journalPath)) throw new Error('No update journal found; there is nothing to roll back.');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  if (journal.state === 'rolled-back') throw new Error('The last update was already rolled back.');
  const save = () => fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return rollbackAll({ root, workDir, journal, deps, log, save });
}

module.exports = { swapIn, rollbackSwap, pruneOld, applyUpdate, recoverFromJournal, stamp };

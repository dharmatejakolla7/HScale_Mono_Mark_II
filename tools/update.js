'use strict';

/**
 * HScale updater, step 3: stage a release and check it, changing nothing live.
 *
 * Usage: node tools/update.js --dry-run [--ref <sha|branch>] [--keep]
 *        node tools/update.js --apply [--ref <sha|branch> | --from-dir <git folder>] [--allow-older] [--accept-risky]   (elevated shell)
 *        node tools/update.js --rollback                                                      (elevated shell)
 *
 * Downloads the target commit from GitHub into <install>_Updates/staging, unpacks it, installs dependencies, syntax-checks
 * the code, runs the unit tests there and previews the pending database migrations. The target is the merge commit
 * of the newest pull request merged into the release branch, or --ref for testing.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Readable } = require('stream');
const apply = require('./apply-update');
const { workDirFor, writeStatus } = require('./update-status');
const { pipeline } = require('stream/promises');

const ROOT = path.resolve(__dirname, '..');

// Only these top-level entries are ever taken from an archive. Everything else (.env, certs, logs, storage,
// node_modules, backups, stray files) stays as it is on this machine, whatever the archive contains.
const CODE_ALLOW = ['backend', 'frontend', 'database', 'service', 'tools', 'docs', 'package.json', 'package-lock.json', 'VERSION.json', 'install.ps1', 'README.md', '.env.example'];
const REQUIRED = ['package.json', 'backend/src/server.js', 'database/scripts', 'frontend'];
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
const MIN_FREE_BYTES = 1024 * 1024 * 1024;

const GITHUB = 'https://api.github.com';
const HEADERS = { Accept: 'application/vnd.github+json', 'User-Agent': 'HScale-Updater' };

async function getJson(url, fetchFn = fetch) {
  const res = await fetchFn(url, { headers: HEADERS, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url}`);
  return res.json();
}

// Pins the update to one immutable commit, so what is checked is exactly what would be installed.
async function resolveTarget({ repo, branch, ref, fetchFn = fetch }) {
  if (ref) {
    const c = await getJson(`${GITHUB}/repos/${repo}/commits/${encodeURIComponent(ref)}`, fetchFn);
    return { sha: c.sha, prNumber: null, label: `commit ${c.sha.slice(0, 7)} (--ref ${ref})` };
  }
  const prs = await getJson(
    `${GITHUB}/repos/${repo}/pulls?state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=30`,
    fetchFn
  );
  const merged = prs.filter((p) => p.merged_at && p.merge_commit_sha).sort((a, b) => b.number - a.number)[0];
  if (!merged) throw new Error(`No pull request has been merged into ${branch} yet. Use --ref <sha> to test with a commit.`);
  return { sha: merged.merge_commit_sha, prNumber: merged.number, label: `PR #${merged.number} ${merged.title}` };
}

async function download(repo, sha, dest, fetchFn = fetch) {
  const res = await fetchFn(`${GITHUB}/repos/${repo}/zipball/${sha}`, { headers: HEADERS, signal: AbortSignal.timeout(180000) });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}).`);
  let size = 0;
  const limit = async function* (source) {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > MAX_ARCHIVE_BYTES) throw new Error('Archive is larger than the allowed size.');
      yield chunk;
    }
  };
  await pipeline(Readable.fromWeb(res.body), limit, fs.createWriteStream(dest));
  return size;
}

function tarPath() {
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(sys) ? sys : 'tar';
}

// Rejects entries that could write outside the target folder before anything is extracted.
function unsafeEntries(names) {
  return names.filter((n) => path.isAbsolute(n) || /^[A-Za-z]:/.test(n) || n.split(/[\\/]/).includes('..'));
}

function extract(zip, dir) {
  const list = spawnSync(tarPath(), ['-tf', zip], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (list.status !== 0) throw new Error(`Could not read the archive: ${list.stderr}`);
  const bad = unsafeEntries(list.stdout.split(/\r?\n/).filter(Boolean));
  if (bad.length) throw new Error(`Archive has unsafe paths (e.g. ${bad[0]}).`);
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync(tarPath(), ['-xf', zip, '-C', dir], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`Extract failed: ${r.stderr}`);
  const tops = fs.readdirSync(dir);
  if (tops.length !== 1 || !fs.statSync(path.join(dir, tops[0])).isDirectory()) throw new Error('Unexpected archive layout.');
  return path.join(dir, tops[0]);
}

function missingRequired(dir) {
  return REQUIRED.filter((p) => !fs.existsSync(path.join(dir, p)));
}

function classifyEntries(entries) {
  return { applied: entries.filter((e) => CODE_ALLOW.includes(e)).sort(), ignored: entries.filter((e) => !CODE_ALLOW.includes(e)).sort() };
}

// Heuristic only: lines in a pending migration that can lose data and deserve a human look.
const RISKY = [
  [/\bDROP\s+TABLE\b/i, 'DROP TABLE'],
  [/\bDROP\s+COLUMN\b/i, 'DROP COLUMN'],
  [/\bTRUNCATE\s+TABLE\b/i, 'TRUNCATE TABLE'],
  [/\bALTER\s+COLUMN\b/i, 'ALTER COLUMN (type change)'],
  [/^\s*DELETE\s+FROM\s+[\w.\[\]]+\s*;?\s*$/im, 'DELETE without WHERE'],
  [/\bsp_rename\b/i, 'sp_rename'],
];
function scanRisky(sql) {
  return RISKY.filter(([re]) => re.test(sql)).map(([, label]) => label);
}

function jsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...jsFiles(full));
    } else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function run(cmd, args, cwd, opts = {}) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32' && cmd === 'npm', ...opts });
}

function lock(lockPath) {
  if (fs.existsSync(lockPath)) {
    const pid = Number(fs.readFileSync(lockPath, 'utf8'));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* stale lock */ }
    if (alive) throw new Error(`Another update is running (process ${pid}).`);
  }
  fs.writeFileSync(lockPath, String(process.pid));
  return () => fs.rmSync(lockPath, { force: true });
}

// The work folder sits beside the install, not in it: Windows does not let a normal account create files at the drive root.
// hold: keep the staged release and the lock for the caller (apply); the caller then calls report.release().
// Machine-specific files that live inside code folders. The Windows service executable is installed under
// backend/src/daemon, so a swapped-in backend without it leaves a service that cannot start.
const CARRY_OVER = ['.env', 'certs', 'backend/src/daemon'];

function carryOver(root, src) {
  const carried = [];
  for (const name of CARRY_OVER) {
    const from = path.join(root, name);
    if (!fs.existsSync(from)) continue;
    fs.cpSync(from, path.join(src, name), { recursive: true, filter: (s) => !s.endsWith('.log') });
    carried.push(name);
  }
  return carried;
}

// Test source: a local folder (for example a git clone) instead of a GitHub download. Skips what is never installed.
function localRelease(dir, dest) {
  const skip = new Set(['node_modules', '.git', '.env', 'certs', 'storage', 'logs']);
  const sha = (spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).stdout || '').trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${dir} is not a git folder, so there is no commit id to record.`);
  fs.cpSync(dir, dest, { recursive: true, filter: (s) => !skip.has(path.basename(s)) || path.dirname(s) !== path.resolve(dir) });
  return { sha, prNumber: null, label: `local folder ${dir} (commit ${sha.slice(0, 7)})` };
}

async function stage({ repo, branch, ref, fromDir, keep = false, hold = false, log = console.log, root = ROOT }) {
  const workDir = workDirFor(root);
  fs.mkdirSync(workDir, { recursive: true });
  const stagingDir = path.join(workDir, 'staging');
  const unlock = lock(path.join(workDir, 'update.lock'));
  const report = { checks: [], warnings: [], risky: [], older: false, workDir };
  let succeeded = false;
  const check = (name, ok, detail = '') => { report.checks.push({ name, ok, detail }); log(`  ${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`); return ok; };
  try {
    const free = fs.statfsSync(path.dirname(root));
    check('Free disk space', free.bavail * free.bsize >= MIN_FREE_BYTES, `${Math.round((free.bavail * free.bsize) / 1048576)} MB free`);

    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    let target;
    let src;
    if (fromDir) {
      src = path.join(stagingDir, 'unpacked', 'local');
      target = localRelease(path.resolve(fromDir), src);
      report.target = target;
      log(`  Target: ${target.label}`);
    } else {
      target = await resolveTarget({ repo, branch, ref });
      report.target = target;
      log(`  Target: ${target.label}`);
      const zip = path.join(stagingDir, 'release.zip');
      const bytes = await download(repo, target.sha, zip);
      check('Downloaded', true, `${Math.round(bytes / 1024)} KB`);
      src = extract(zip, path.join(stagingDir, 'unpacked'));
      check('Archive is for the pinned commit', path.basename(src).endsWith(target.sha.slice(0, 7)), path.basename(src));
    }
    const missing = missingRequired(src);
    if (!check('Required files present', missing.length === 0, missing.join(', '))) throw new Error('The release is missing required files.');

    const { applied, ignored } = classifyEntries(fs.readdirSync(src));
    report.src = src;
    report.applied = applied;
    report.ignored = ignored;
    log(`  Would replace: ${applied.join(', ')}`);
    log(`  Never taken from the archive: ${ignored.join(', ') || '(nothing)'}`);

    // Run the checks against a copy of the real configuration, as the new code will see it.
    carryOver(root, src);

    const install = run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], src);
    if (!check('npm ci', install.status === 0, install.status === 0 ? '' : (install.stderr || '').split('\n').slice(-3).join(' '))) throw new Error('Dependency install failed.');

    const broken = jsFiles(src).filter((f) => !/[\\/]node_modules[\\/]/.test(f) && run(process.execPath, ['--check', f], src).status !== 0);
    check('JavaScript syntax', broken.length === 0, broken.map((f) => path.relative(src, f)).join(', '));

    const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
    if (pkg.scripts && pkg.scripts.test) {
      const t = run('npm', ['test'], src);
      check('Unit tests', t.status === 0, t.status === 0 ? '' : `${(t.stdout || '').split('\n').filter((l) => /fail|not ok/i.test(l)).slice(0, 3).join(' ')}`);
    } else {
      report.warnings.push('This release has no unit tests to run.');
      log('  WARN This release has no unit tests to run.');
    }

    // Migration preview against the real database, read-only.
    const { parseEnv, settingsFromEnv, apply, listScripts } = require('../database/migrate');
    const env = parseEnv(fs.readFileSync(path.join(root, '.env'), 'utf8'));
    const { server, dbName } = settingsFromEnv(env);
    const lines = [];
    const scriptsDir = path.join(src, 'database', 'scripts');
    const result = apply({ server, dbName, variables: {}, statusOnly: true, scriptsDir, log: (l) => lines.push(l) });
    report.pending = result.pending;
    lines.filter((l) => /WARNING/.test(l)).forEach((l) => { report.warnings.push(l.trim()); log(`  WARN ${l.trim()}`); });
    log(`  Pending migrations: ${result.pending.length ? result.pending.join(', ') : 'none'}`);
    const inArchive = new Set(listScripts(scriptsDir).map((f) => f.name));
    const here = listScripts(path.join(root, 'database', 'scripts')).map((f) => f.name);
    const behind = here.filter((n) => !inArchive.has(n));
    report.older = behind.length > 0;
    if (behind.length) {
      report.warnings.push(`This release is older than the installed code: it lacks ${behind.join(', ')}.`);
      log(`  WARN This release lacks scripts already installed here (${behind.join(', ')}). It is older than this install.`);
    }
    for (const name of result.pending) {
      const risky = scanRisky(fs.readFileSync(path.join(scriptsDir, name), 'utf8'));
      if (risky.length) { report.risky.push(`${name}: ${risky.join(', ')}`); report.warnings.push(`${name} contains: ${risky.join(', ')}`); log(`  WARN ${name} contains: ${risky.join(', ')} - review before updating.`); }
    }

    report.ok = report.checks.every((c) => c.ok);
    succeeded = true;
    report.release = () => { if (!keep) fs.rmSync(stagingDir, { recursive: true, force: true }); unlock(); };
    if (!hold) report.release();
    return report;
  } finally {
    if (!succeeded) {
      if (!keep) fs.rmSync(stagingDir, { recursive: true, force: true });
      unlock();
    }
  }
}

const SC_STATE = /STATE\s*:\s*\d+\s+(\w+)/;

// 'RUNNING' | 'STOPPED' | ... from `sc query` output, or null when the service does not exist.
function parseScState(output) {
  const m = SC_STATE.exec(output || '');
  return m ? m[1] : null;
}

function isElevated() {
  return spawnSync('net', ['session'], { windowsHide: true }).status === 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Windows service id of the install: the winsw executable name, lower-cased (e.g. hscaleexpress2.exe).
function serviceId(env) {
  return `${(env.SERVICE_NAME || 'HScaleExpress').toLowerCase()}.exe`;
}

async function waitFor(fn, want, what, seconds = 60) {
  for (let i = 0; i < seconds; i += 1) {
    if ((await fn()) === want) return;
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

function realDeps({ root, env, workDir, log = console.log }) {
  const migrate = require('../database/migrate');
  const backupLib = require('../database/backup');
  const svc = serviceId(env);
  const state = () => parseScState(spawnSync('sc.exe', ['query', svc], { encoding: 'utf8', windowsHide: true }).stdout);
  const { server, dbName, variables } = migrate.settingsFromEnv(env);
  const port = Number(env.HTTP_PORT) || 5050;
  return {
    async stopService() {
      const s = state();
      if (s === null) throw new Error(`Service ${svc} was not found.`);
      if (s === 'STOPPED') return;
      spawnSync('sc.exe', ['stop', svc], { windowsHide: true });
      await waitFor(state, 'STOPPED', 'the service to stop');
    },
    async startService() {
      if (state() === 'RUNNING') return;
      const r = spawnSync('sc.exe', ['start', svc], { encoding: 'utf8', windowsHide: true });
      if (r.status !== 0 && state() !== 'RUNNING' && state() !== 'START_PENDING') throw new Error(`Could not start ${svc}: ${(r.stdout || '').trim()}`);
      await waitFor(state, 'RUNNING', 'the service to start');
    },
    async backup() {
      const b = backupLib.backup({ ...backupLib.settings(), tag: 'preupdate' });
      log(`  Backup: ${b.file}`);
      return b;
    },
    async migrate() {
      const r = migrate.apply({ server, dbName, variables, scriptsDir: path.join(root, 'database', 'scripts'), log });
      return r.ran;
    },
    async restoreDb(file) {
      backupLib.restore({ server, dbName, file, replace: true });
    },
    async health() {
      let last = 'no answer';
      for (let i = 0; i < 30; i += 1) {
        try {
          const res = await fetch(`http://localhost:${port}/api/health`, { signal: AbortSignal.timeout(4000) });
          if (res.ok) return;
          last = `HTTP ${res.status}`;
        } catch (e) { last = e.message; }
        await sleep(2000);
      }
      throw new Error(`The service did not become healthy (${last}).`);
    },
    async recordVersion(target) {
      if (!/^[0-9a-f]{40}$/.test(target.sha)) throw new Error('Unexpected commit id.');
      const pr = Number.isInteger(target.prNumber) ? target.prNumber : 'NULL';
      migrate.query(server, `UPDATE [${dbName}].dbo.SystemVersion SET LastAppliedPrNumber = ISNULL(${pr}, LastAppliedPrNumber), LastAppliedCommitSha = '${target.sha}', LastAppliedAt = SYSDATETIMEOFFSET(), UpdatedAt = SYSDATETIMEOFFSET() WHERE SystemVersionId = 1;`);
      const vf = path.join(root, 'VERSION.json');
      let cur = {};
      try { cur = JSON.parse(fs.readFileSync(vf, 'utf8')); } catch { /* keep defaults */ }
      fs.writeFileSync(vf, JSON.stringify({ ...cur, lastAppliedPrNumber: Number.isInteger(target.prNumber) ? target.prNumber : cur.lastAppliedPrNumber || 0, lastAppliedCommitSha: target.sha }, null, 2));
    },
  };
}

// Mirrors console output into the update log, because the scheduled task has no window to read it from.
function teeLog(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const name of ['log', 'error']) {
    const orig = console[name].bind(console);
    console[name] = (...args) => { orig(...args); try { fs.appendFileSync(file, `${args.join(' ')}\n`); } catch { /* logging is best effort */ } };
  }
}

function alreadyInstalled(sha) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'VERSION.json'), 'utf8')).lastAppliedCommitSha === sha; } catch { return false; }
}

function requireElevated() {
  if (!isElevated()) throw new Error('Run this from an elevated (Administrator) shell: it stops and starts the Windows service.');
}

// Everything the release brings, except tools/ (this script is running from it) and with the freshly installed node_modules.
function swapEntries(applied) {
  return [...applied.filter((e) => e !== 'tools'), 'node_modules'];
}

async function main() {
  const flag = (n) => process.argv.includes(n);
  const refAt = process.argv.indexOf('--ref');
  const ref = refAt >= 0 ? process.argv[refAt + 1] : undefined;
  const dirAt = process.argv.indexOf('--from-dir');
  const fromDir = dirAt >= 0 ? process.argv[dirAt + 1] : undefined;
  const { updates } = require('../backend/src/config');
  const { parseEnv } = require('../database/migrate');

  if (flag('--rollback')) {
    requireElevated();
    const env = parseEnv(fs.readFileSync(path.join(ROOT, '.env'), 'utf8'));
    const workDir = workDirFor(ROOT);
    const problems = await apply.recoverFromJournal({ root: ROOT, workDir, deps: realDeps({ root: ROOT, env, workDir }) });
    console.log(problems.length ? `\nRollback finished with problems:\n- ${problems.join('\n- ')}` : '\nRolled back. The previous version is running.');
    process.exit(problems.length ? 1 : 0);
  }

  if (!flag('--dry-run') && !flag('--apply')) throw new Error('Choose --dry-run (check a release), --apply (install it) or --rollback.');

  if (flag('--dry-run')) {
    console.log('HScale update dry run (nothing live is changed)\n');
    const report = await stage({ repo: updates.repo, branch: updates.branch, ref, fromDir, keep: flag('--keep') });
    console.log(`\n${report.ok ? 'Dry run passed.' : 'Dry run FAILED.'} ${report.warnings.length} warning(s).`);
    process.exit(report.ok ? 0 : 1);
  }

  requireElevated();
  teeLog(path.join(workDirFor(ROOT), 'update.log'));
  console.log(`HScale update ${new Date().toISOString()}: checking the release first\n`);
  writeStatus(ROOT, 'checking', 'Checking the new version');
  let report;
  try {
    report = await stage({ repo: updates.repo, branch: updates.branch, ref, fromDir, hold: true });
  } catch (err) {
    writeStatus(ROOT, 'failed', `Nothing was changed. ${err.message}`);
    throw err;
  }
  try {
    if (!report.ok) throw new Error('The release failed its checks. Nothing was changed.');
    if (alreadyInstalled(report.target.sha) && !flag('--force')) {
      writeStatus(ROOT, 'done', 'HScale is already up to date.');
      console.log('Already up to date.');
      return;
    }
    if (report.older && !flag('--allow-older')) throw new Error('This release is older than the installed code. Nothing was changed. Use --allow-older to install it anyway.');
    if (report.risky.length && !flag('--accept-risky')) throw new Error(`Migrations that can remove data need your approval (${report.risky.join('; ')}). Nothing was changed. Review them, then add --accept-risky.`);
    const env = parseEnv(fs.readFileSync(path.join(ROOT, '.env'), 'utf8'));
    console.log('\nApplying the update (the application will be unavailable for a minute or two)\n');
    writeStatus(ROOT, 'applying', 'Installing the update. HScale will restart.');
    const result = await apply.applyUpdate({ root: ROOT, workDir: report.workDir, src: report.src, target: report.target, entries: swapEntries(report.applied), deps: realDeps({ root: ROOT, env, workDir: report.workDir }) });
    if (!result.ok) {
      console.error(`\nUpdate failed: ${result.error}\n${result.rolledBack ? 'The previous version is running again.' : `Rollback had problems:\n- ${result.problems.join('\n- ')}`}`);
      writeStatus(ROOT, 'failed', result.rolledBack ? `The update failed and was undone: ${result.error}` : `The update failed and the rollback needs attention: ${result.error}`);
      process.exitCode = 1;
      return;
    }
    // tools/ is copied last: nothing in the running update depends on it any more.
    if (fs.existsSync(path.join(report.src, 'tools'))) fs.cpSync(path.join(report.src, 'tools'), path.join(ROOT, 'tools'), { recursive: true });
    writeStatus(ROOT, 'done', 'HScale was updated.');
    console.log('\nUpdate complete.');
  } catch (err) {
    writeStatus(ROOT, 'failed', `Nothing was changed. ${err.message}`);
    throw err;
  } finally {
    report.release();
  }
}

module.exports = { resolveTarget, unsafeEntries, classifyEntries, scanRisky, missingRequired, parseScState, serviceId, swapEntries, carryOver, CODE_ALLOW };

if (require.main === module) {
  main().catch((err) => {
    console.error(`\nUpdate failed: ${err.message}`);
    process.exit(1);
  });
}

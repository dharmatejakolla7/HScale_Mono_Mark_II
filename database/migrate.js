'use strict';

/**
 * Applies database/scripts/*.sql once each and records them in dbo.SchemaMigrations.
 *
 * Usage: node database/migrate.js [options]   (npm run migrate -- [options])
 *   --status     show applied / pending scripts, change nothing
 *   --dry-run    show what would run, change nothing
 *   --baseline   existing install with no tracking yet: record every script as applied WITHOUT running it
 *   --run-all    existing install with no tracking yet: re-run every script (they are idempotent), then record them
 *
 * New scripts must be idempotent, wrap their changes in a transaction, and never edit an applied script.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const bcrypt = require('bcryptjs');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS_DIR = path.join(__dirname, 'scripts');
const SAFE_NAME = /^[A-Za-z0-9_]+$/;
const SAFE_FILE = /^[A-Za-z0-9_.-]+\.sql$/;

function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=(.*)$/.exec(line);
    if (match) values[match[1]] = match[2].trim();
  }
  return values;
}

function settingsFromEnv(env, { resetAdmin = false } = {}) {
  const dbName = env.DB_NAME || 'HScale';
  if (!SAFE_NAME.test(dbName)) throw new Error(`DB_NAME "${dbName}" has characters that are not allowed.`);
  return {
    server: env.SQLCMD_SERVER || '.\\SQLEXPRESS',
    dbName,
    variables: {
      DB_NAME: dbName,
      APP_LOGIN: env.DB_USER || 'hscale_app',
      APP_PASSWORD: env.DB_PASSWORD,
      ADMIN_HASH: bcrypt.hashSync('HSCALEADMIN', 12),
      RESET_ADMIN: resetAdmin ? '1' : '0',
      // Hash of random bytes that are thrown away, so demo accounts have no usable password.
      DEMO_HASH: bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 12),
    },
  };
}

function sqlcmd(server, args) {
  const result = spawnSync('sqlcmd', ['-S', server, '-E', '-C', '-b', '-I', ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`Could not run sqlcmd (${result.error.message}). Install the SQL Server command line tools.`);
  }
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}`.trim() };
}

function runSqlFile(server, file, variables) {
  const args = ['-i', file];
  for (const [key, value] of Object.entries(variables)) args.push('-v', `${key}=${value}`);
  const { status, output } = sqlcmd(server, args);
  if (output) console.log(output.replace(/^/gm, '    '));
  if (status !== 0) throw new Error(`${path.basename(file)} failed (sqlcmd exit code ${status}).`);
}

function query(server, sql) {
  const { status, output } = sqlcmd(server, ['-h', '-1', '-W', '-Q', `SET NOCOUNT ON; ${sql}`]);
  if (status !== 0) throw new Error(`Query failed: ${output}`);
  return output ? output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
}

// Line endings are normalised so a checkout with CRLF and one with LF hash the same.
function checksum(text) {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

function listScripts(dir = SCRIPTS_DIR) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => {
      if (!SAFE_FILE.test(name)) throw new Error(`Script name "${name}" has characters that are not allowed.`);
      return { name, path: path.join(dir, name), checksum: checksum(fs.readFileSync(path.join(dir, name), 'utf8')) };
    });
}

// applied: Map(name -> checksum). "changed" = applied scripts whose file was edited afterwards.
function pickPending(files, applied) {
  return {
    pending: files.filter((f) => !applied.has(f.name)),
    changed: files.filter((f) => applied.has(f.name) && applied.get(f.name) !== f.checksum),
  };
}

function getState(server, dbName) {
  const [state] = query(
    server,
    `SELECT CASE WHEN DB_ID(N'${dbName}') IS NULL THEN 'nodb'
       WHEN OBJECT_ID(N'[${dbName}].dbo.SchemaMigrations', N'U') IS NULL THEN
         CASE WHEN OBJECT_ID(N'[${dbName}].dbo.Users', N'U') IS NULL THEN 'empty' ELSE 'untracked' END
       ELSE 'tracked' END;`
  );
  return state;
}

function getApplied(server, dbName) {
  const applied = new Map();
  for (const line of query(server, `SELECT ScriptName + '|' + Checksum FROM [${dbName}].dbo.SchemaMigrations ORDER BY ScriptName;`)) {
    const [name, sum] = line.split('|');
    applied.set(name, sum);
  }
  return applied;
}

function ensureTable(server, dbName) {
  query(
    server,
    `USE [${dbName}];
     IF OBJECT_ID(N'dbo.SchemaMigrations', N'U') IS NULL
       CREATE TABLE dbo.SchemaMigrations (
         ScriptName NVARCHAR(200) NOT NULL CONSTRAINT PK_SchemaMigrations PRIMARY KEY,
         Checksum   CHAR(64)      NOT NULL,
         AppliedAt  DATETIMEOFFSET(0) NOT NULL CONSTRAINT DF_SchemaMigrations_AppliedAt DEFAULT SYSDATETIMEOFFSET(),
         Baselined  BIT           NOT NULL CONSTRAINT DF_SchemaMigrations_Baselined DEFAULT 0
       );`
  );
}

function record(server, dbName, file, baselined) {
  query(
    server,
    `INSERT INTO [${dbName}].dbo.SchemaMigrations (ScriptName, Checksum, Baselined)
     VALUES (N'${file.name}', '${file.checksum}', ${baselined ? 1 : 0});`
  );
}

function apply({
  server,
  dbName,
  variables,
  statusOnly = false,
  dryRun = false,
  baseline = false,
  runAll = false,
  runAllIfUntracked = false,
  rerun = [],
  scriptsDir = SCRIPTS_DIR,
  log = console.log,
}) {
  const files = listScripts(scriptsDir);
  const state = getState(server, dbName);
  const applied = state === 'tracked' ? getApplied(server, dbName) : new Map();
  const { pending, changed } = pickPending(files, applied);

  log(`  Database ${dbName} on ${server}: ${state}, ${applied.size} applied, ${pending.length} pending`);
  for (const f of changed) log(`  WARNING: ${f.name} was edited after it was applied. Add a new script instead of editing an old one.`);

  if (statusOnly || dryRun) {
    for (const f of pending) log(`  ${dryRun ? 'Would run' : 'Pending'}: ${f.name}`);
    return { ran: [], baselined: [], pending: pending.map((f) => f.name) };
  }

  const untracked = state === 'untracked';
  if (baseline && state === 'tracked') throw new Error('Tracking already exists, so --baseline has nothing to do.');
  if (untracked && !baseline && !runAll && !runAllIfUntracked) {
    throw new Error(
      'This database was installed before migration tracking existed. Run with --baseline if it is already up to date ' +
        '(records every script without running it), or --run-all to re-run every script (they are idempotent) and record them.'
    );
  }

  const ran = [];
  const baselined = [];
  if (untracked && baseline) {
    ensureTable(server, dbName);
    for (const f of pending) {
      record(server, dbName, f, true);
      baselined.push(f.name);
      log(`  Baselined ${f.name}`);
    }
    return { ran, baselined, pending: [] };
  }

  // Scripts that act on a flag (004 + RESET_ADMIN) run again even when already recorded.
  for (const f of files.filter((x) => rerun.includes(x.name) && applied.has(x.name))) {
    log(`  Re-running ${f.name} on ${server}`);
    runSqlFile(server, f.path, variables);
  }
  for (const f of pending) {
    log(`  Running ${f.name} on ${server}`);
    runSqlFile(server, f.path, variables);
    ensureTable(server, dbName);
    record(server, dbName, f, false);
    ran.push(f.name);
  }
  return { ran, baselined, pending: [] };
}

function main() {
  const flag = (name) => process.argv.includes(name);
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) throw new Error('.env not found. Run "npm run setup" first.');
  const { server, dbName, variables } = settingsFromEnv(parseEnv(fs.readFileSync(envPath, 'utf8')));
  const result = apply({
    server,
    dbName,
    variables,
    statusOnly: flag('--status'),
    dryRun: flag('--dry-run'),
    baseline: flag('--baseline'),
    runAll: flag('--run-all'),
  });
  console.log(`\nDone. ran=${result.ran.length} baselined=${result.baselined.length} pending=${result.pending.length}`);
}

module.exports = { parseEnv, settingsFromEnv, runSqlFile, checksum, listScripts, pickPending, apply, query };

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`\nMigration failed: ${err.message}`);
    process.exit(1);
  }
}

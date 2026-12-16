'use strict';

/**
 * Database backup and restore for HScale.
 *
 * Usage: node database/backup.js <command> [options]   (npm run db:backup -- <command>)
 *   backup [--tag <word>]                 full COPY_ONLY backup with checksums, verified, old ones pruned
 *   verify <file>                         RESTORE VERIFYONLY on a backup file
 *   restore <file> --as <database>        restore into a NEW database (refuses to overwrite one)
 *   restore <file> --replace              restore over the configured database (stop the app first)
 *   list                                  backups in the backup folder
 *
 * Backups go to BACKUP_DIR from .env, otherwise SQL Server's default backup folder. The SQL Server service
 * account writes the file, so a custom BACKUP_DIR must be writable by it.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseEnv } = require('./migrate');

const ROOT = path.resolve(__dirname, '..');
const SAFE_NAME = /^[A-Za-z0-9_]+$/;
const KEEP_DEFAULT = 3;

function sqlcmd(server, args) {
  const r = spawnSync('sqlcmd', ['-S', server, '-E', '-C', '-b', '-I', ...args], { encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error(`Could not run sqlcmd (${r.error.message}). Install the SQL Server command line tools.`);
  return { status: r.status, output: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

function query(server, sql) {
  const { status, output } = sqlcmd(server, ['-h', '-1', '-W', '-s', '|', '-Q', `SET NOCOUNT ON; ${sql}`]);
  if (status !== 0) throw new Error(output);
  return output ? output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
}

const lit = (s) => s.replace(/'/g, "''");

function assertName(name) {
  if (!SAFE_NAME.test(name)) throw new Error(`Database name "${name}" has characters that are not allowed.`);
  return name;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function backupFileName(dbName, date, tag = '') {
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const suffix = tag ? `_${tag.replace(/[^A-Za-z0-9]/g, '')}` : '';
  return `${dbName}_${stamp}${suffix}.bak`;
}

// Oldest first beyond `keep`; only this database's own backup files are candidates.
function pickToPrune(names, dbName, keep) {
  const own = names.filter((n) => n.startsWith(`${dbName}_`) && n.endsWith('.bak')).sort();
  return own.slice(0, Math.max(0, own.length - keep));
}

// RESTORE FILELISTONLY rows (sqlcmd '|' separated): LogicalName|PhysicalName|Type|...
function parseFileList(lines) {
  return lines
    .map((l) => l.split('|'))
    .filter((c) => c.length >= 3 && (c[2] === 'D' || c[2] === 'L'))
    .map((c) => ({ logical: c[0], type: c[2] }));
}

function settings() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) throw new Error('.env not found. Run "npm run setup" first.');
  const env = parseEnv(fs.readFileSync(envPath, 'utf8'));
  const server = env.SQLCMD_SERVER || '.\\SQLEXPRESS';
  const dbName = assertName(env.DB_NAME || 'HScale');
  let dir = env.BACKUP_DIR;
  if (!dir) [dir] = query(server, "SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS NVARCHAR(400));");
  if (!dir) throw new Error('No backup folder: set BACKUP_DIR in .env.');
  return { server, dbName, dir, keep: Number(env.BACKUP_KEEP) > 0 ? Number(env.BACKUP_KEEP) : KEEP_DEFAULT };
}

function verify(server, file) {
  const { status, output } = sqlcmd(server, ['-Q', `RESTORE VERIFYONLY FROM DISK = N'${lit(file)}' WITH CHECKSUM;`]);
  if (status !== 0) throw new Error(`Backup verification failed: ${output}`);
}

function backup({ server, dbName, dir, keep, tag = '', now = new Date() }) {
  const file = path.join(dir, backupFileName(dbName, now, tag));
  // COPY_ONLY: does not disturb any other backup chain. CHECKSUM: catches corruption now and at restore.
  const { status, output } = sqlcmd(server, [
    '-Q',
    `BACKUP DATABASE [${dbName}] TO DISK = N'${lit(file)}' WITH COPY_ONLY, CHECKSUM, INIT, NAME = N'${dbName} pre-update';`,
  ]);
  if (status !== 0) throw new Error(`Backup failed: ${output}`);
  verify(server, file);
  const pruned = [];
  let warning = '';
  try {
    for (const name of pickToPrune(fs.readdirSync(dir), dbName, keep)) {
      fs.unlinkSync(path.join(dir, name));
      pruned.push(name);
    }
  } catch (err) {
    // The backup is already written and verified; only the clean-up of old files failed.
    warning = `Old backups were not pruned (${err.code || err.message}). Set BACKUP_DIR to a folder this account can read and delete from.`;
  }
  return { file, pruned, warning };
}

function restore({ server, dbName, file, asName, replace }) {
  if (!!asName === !!replace) throw new Error('Give exactly one of --as <new database> or --replace.');
  const target = assertName(asName || dbName);
  if (!fs.existsSync(file)) throw new Error(`Backup file not found: ${file}`);
  verify(server, file);

  const exists = query(server, `SELECT DB_ID(N'${target}');`)[0] !== 'NULL';
  if (exists && !replace) throw new Error(`Database ${target} already exists. Use --replace to overwrite the configured database.`);

  const [dataDir, logDir] = query(
    server,
    "SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS NVARCHAR(400)) + '|' + CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS NVARCHAR(400));"
  )[0].split('|');
  const files = parseFileList(query(server, `RESTORE FILELISTONLY FROM DISK = N'${lit(file)}';`));
  if (!files.length) throw new Error('Could not read the file list from the backup.');
  const moves = files
    .map((f, i) => `MOVE N'${lit(f.logical)}' TO N'${lit(path.join(f.type === 'L' ? logDir : dataDir, `${target}_${i}${f.type === 'L' ? '.ldf' : '.mdf'}`))}'`)
    .join(', ');

  const sql = replace
    ? `ALTER DATABASE [${target}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
       RESTORE DATABASE [${target}] FROM DISK = N'${lit(file)}' WITH REPLACE, CHECKSUM;
       ALTER DATABASE [${target}] SET MULTI_USER;`
    : `RESTORE DATABASE [${target}] FROM DISK = N'${lit(file)}' WITH CHECKSUM, ${moves};`;
  const { status, output } = sqlcmd(server, ['-Q', sql]);
  if (status !== 0) throw new Error(`Restore failed: ${output}`);
  return { database: target };
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const opt = (name) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const s = settings();
  if (command === 'backup') {
    const r = backup({ ...s, tag: opt('--tag') || '' });
    console.log(`Backup verified: ${r.file}`);
    if (r.warning) console.log(`WARNING: ${r.warning}`);
    if (r.pruned.length) console.log(`Removed old backups: ${r.pruned.join(', ')}`);
  } else if (command === 'verify') {
    verify(s.server, rest[0]);
    console.log('Backup is readable and its checksums are valid.');
  } else if (command === 'restore') {
    const r = restore({ ...s, file: rest[0], asName: opt('--as'), replace: rest.includes('--replace') });
    console.log(`Restored into database ${r.database}.`);
  } else if (command === 'list') {
    for (const n of fs.readdirSync(s.dir).filter((f) => f.startsWith(`${s.dbName}_`) && f.endsWith('.bak')).sort()) console.log(path.join(s.dir, n));
  } else {
    throw new Error('Commands: backup, verify <file>, restore <file> --as <db> | --replace, list');
  }
}

module.exports = { backupFileName, pickToPrune, parseFileList, backup, restore, verify, settings };

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`\nBackup tool failed: ${err.message}`);
    process.exit(1);
  }
}

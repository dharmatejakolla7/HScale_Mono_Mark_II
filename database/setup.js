'use strict';

/**
 * One-time (and re-runnable) setup:
 *   1. creates .env from .env.example with a generated SQL password and JWT secret
 *   2. runs database/scripts/*.sql through sqlcmd using Windows authentication
 *
 * Usage: npm run setup [-- options]
 *   --reset-admin         reset HSCALEADMIN to the default password and unlock it
 *   --demo-users          add sample staff (DEMO.* usernames, cannot sign in) to try out Users & Roles
 *   --remove-demo-users   remove the sample staff again
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const bcrypt = require('bcryptjs');

const ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const SCRIPTS_DIR = path.join(__dirname, 'scripts');
const DEMO_DIR = path.join(__dirname, 'demo');

const ADMIN_USERNAME = 'HSCALEADMIN';
const ADMIN_DEFAULT_PASSWORD = 'HSCALEADMIN';

function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=(.*)$/.exec(line);
    if (match) values[match[1]] = match[2].trim();
  }
  return values;
}

function setEnvValue(text, key, value) {
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  return pattern.test(text) ? text.replace(pattern, `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`;
}

function ensureEnvFile() {
  let text = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : fs.readFileSync(ENV_EXAMPLE, 'utf8');
  const current = parseEnv(text);

  if (!current.DB_PASSWORD) {
    // Satisfies the Windows password policy (upper, lower, digit, symbol) that CHECK_POLICY enforces.
    text = setEnvValue(text, 'DB_PASSWORD', `Hs9!${crypto.randomBytes(18).toString('base64url')}`);
  }
  if (!current.JWT_SECRET) {
    text = setEnvValue(text, 'JWT_SECRET', crypto.randomBytes(48).toString('base64url'));
  }
  fs.writeFileSync(ENV_PATH, text, { encoding: 'utf8', mode: 0o600 });
  return parseEnv(text);
}

function runSqlFile(server, file, variables) {
  const args = ['-S', server, '-E', '-C', '-b', '-I', '-i', file];
  for (const [key, value] of Object.entries(variables)) args.push('-v', `${key}=${value}`);

  const result = spawnSync('sqlcmd', args, { encoding: 'utf8', windowsHide: true });
  if (result.error) {
    throw new Error(`Could not run sqlcmd (${result.error.message}). Install the SQL Server command line tools.`);
  }
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (output) console.log(output.replace(/^/gm, '    '));
  if (result.status !== 0) throw new Error(`${path.basename(file)} failed (sqlcmd exit code ${result.status}).`);
}

function main() {
  const resetAdmin = process.argv.includes('--reset-admin');
  const addDemo = process.argv.includes('--demo-users');
  const removeDemo = process.argv.includes('--remove-demo-users');
  if (addDemo && removeDemo) throw new Error('Use either --demo-users or --remove-demo-users, not both.');
  console.log('HScale setup\n');

  const env = ensureEnvFile();
  console.log(`  .env ready (${ENV_PATH})`);

  const server = env.SQLCMD_SERVER || '.\\SQLEXPRESS';
  const variables = {
    DB_NAME: env.DB_NAME || 'HScale',
    APP_LOGIN: env.DB_USER || 'hscale_app',
    APP_PASSWORD: env.DB_PASSWORD,
    ADMIN_HASH: bcrypt.hashSync(ADMIN_DEFAULT_PASSWORD, 12),
    RESET_ADMIN: resetAdmin ? '1' : '0',
    // Hash of random bytes that are thrown away, so demo accounts have no usable password.
    DEMO_HASH: bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 12),
  };

  const files = fs
    .readdirSync(SCRIPTS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    console.log(`  Running ${file} on ${server}`);
    runSqlFile(server, path.join(SCRIPTS_DIR, file), variables);
  }

  const demoScript = addDemo ? 'demo_users.sql' : removeDemo ? 'demo_users_remove.sql' : null;
  if (demoScript) {
    console.log(`  Running demo/${demoScript} on ${server}`);
    runSqlFile(server, path.join(DEMO_DIR, demoScript), variables);
  }

  console.log(`\nDone. Initial sign-in: ${ADMIN_USERNAME} / ${ADMIN_DEFAULT_PASSWORD}`);
}

try {
  main();
} catch (err) {
  console.error(`\nSetup failed: ${err.message}`);
  process.exit(1);
}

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
const { parseEnv, settingsFromEnv, runSqlFile, apply } = require('./migrate');

const ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const DEMO_DIR = path.join(__dirname, 'demo');

const ADMIN_USERNAME = 'HSCALEADMIN';
const ADMIN_DEFAULT_PASSWORD = 'HSCALEADMIN';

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

function main() {
  const resetAdmin = process.argv.includes('--reset-admin');
  const addDemo = process.argv.includes('--demo-users');
  const removeDemo = process.argv.includes('--remove-demo-users');
  if (addDemo && removeDemo) throw new Error('Use either --demo-users or --remove-demo-users, not both.');
  console.log('HScale setup\n');

  const env = ensureEnvFile();
  console.log(`  .env ready (${ENV_PATH})`);

  const { server, dbName, variables } = settingsFromEnv(env, { resetAdmin });

  // Tracks which scripts ran; an install made before tracking existed is re-run in full (the scripts are idempotent).
  apply({ server, dbName, variables, runAllIfUntracked: true, rerun: resetAdmin ? ['004_seed.sql'] : [] });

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

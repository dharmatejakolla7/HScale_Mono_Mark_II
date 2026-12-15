'use strict';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../config');
const users = require('../repositories/user.repository');
const logger = require('../utils/logger');
const { passwordProblem } = require('../utils/password-policy');
const { ValidationError } = require('../utils/http-errors');

// Compared against when the username does not exist, so response time does not reveal valid usernames.
const DUMMY_HASH = bcrypt.hashSync('hscale-timing-guard', 12);
const TOKEN_ISSUER = 'HScaleExpress';
const TOKEN_AUDIENCE = 'hscale-web';

class AuthError extends Error {
  constructor(code, message, status = 401) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const invalidCredentials = () =>
  new AuthError('INVALID_CREDENTIALS', 'The username or password you entered is incorrect.');
const accountLocked = () =>
  new AuthError(
    'ACCOUNT_LOCKED',
    `This account is temporarily locked after too many failed attempts. Try again in ${config.auth.lockoutMinutes} minutes.`,
    423
  );

async function audit(entry) {
  try {
    await users.logLoginAttempt(entry);
  } catch (err) {
    logger.error('Failed to write login audit record', err);
  }
}

async function authenticate(username, password, meta) {
  const name = typeof username === 'string' ? username.trim() : '';
  const pwd = typeof password === 'string' ? password : '';
  if (!name || !pwd) {
    throw new AuthError('VALIDATION', 'Enter your username and password.', 400);
  }
  if (name.length > 50 || pwd.length > 128) throw invalidCredentials();

  const base = { username: name, ipAddress: meta.ipAddress, userAgent: meta.userAgent };
  const user = await users.findForLogin(name);

  if (!user) {
    await bcrypt.compare(pwd, DUMMY_HASH);
    await audit({ ...base, succeeded: false, failureReason: 'UNKNOWN_USER' });
    throw invalidCredentials();
  }

  const fail = async (reason, error) => {
    await audit({ ...base, userId: user.UserId, succeeded: false, failureReason: reason });
    throw error;
  };

  if (!user.IsActive) {
    await fail(
      'INACTIVE',
      new AuthError('ACCOUNT_DISABLED', 'This account has been disabled. Contact your administrator.', 403)
    );
  }
  if (user.IsLockedOut) await fail('LOCKED', accountLocked());

  if (!(await bcrypt.compare(pwd, user.PasswordHash))) {
    const nowLocked = await users.registerFailure(
      user.UserId,
      config.auth.maxFailedAttempts,
      config.auth.lockoutMinutes
    );
    await fail('BAD_PASSWORD', nowLocked ? accountLocked() : invalidCredentials());
  }

  await users.registerSuccess(user.UserId);
  await audit({ ...base, userId: user.UserId, succeeded: true });
  return users.findProfileById(user.UserId);
}

function issueToken(profile) {
  return jwt.sign({ sub: String(profile.id), usr: profile.username, role: profile.role.code }, config.auth.jwtSecret, {
    expiresIn: `${config.auth.sessionHours}h`,
    issuer: TOKEN_ISSUER,
    audience: TOKEN_AUDIENCE,
  });
}

function verifyToken(token) {
  try {
    return jwt.verify(token, config.auth.jwtSecret, { issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE });
  } catch {
    return null;
  }
}

/**
 * True when the session token was issued before the user's last password change. JWT `iat` has one-second
 * resolution, so a token issued in the same second as the change is still accepted.
 */
function sessionPredatesPassword(session, profile) {
  if (!profile.passwordChangedAt) return false;
  return session.iat < Math.floor(new Date(profile.passwordChangedAt).getTime() / 1000);
}

/** Users changing their own password. Returns the updated profile for re-issuing the session. */
async function changeOwnPassword(userId, currentPassword, newPassword) {
  const profile = await users.findProfileById(userId);
  if (!profile || !profile.isActive) throw new AuthError('UNAUTHENTICATED', 'Please sign in.', 401);

  const errors = {};
  if (typeof currentPassword !== 'string' || !currentPassword) errors.currentPassword = 'Enter your current password.';
  const problem = passwordProblem(newPassword, profile.username);
  if (problem) errors.newPassword = problem;
  if (Object.keys(errors).length) throw new ValidationError(errors);

  const hash = await users.getPasswordHash(userId);
  if (!hash || !(await bcrypt.compare(currentPassword, hash))) {
    throw new ValidationError({ currentPassword: 'Your current password is incorrect.' });
  }
  if (await bcrypt.compare(newPassword, hash)) {
    throw new ValidationError({ newPassword: 'Choose a password different from your current one.' });
  }

  await users.setPassword(userId, await bcrypt.hash(newPassword, 12), false, userId);
  return users.findProfileById(userId);
}

module.exports = { AuthError, authenticate, issueToken, verifyToken, sessionPredatesPassword, changeOwnPassword };

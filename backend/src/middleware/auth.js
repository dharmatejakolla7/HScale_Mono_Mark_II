'use strict';

const config = require('../config');
const { verifyToken, sessionPredatesPassword } = require('../services/auth.service');
const users = require('../repositories/user.repository');
const privileges = require('../repositories/privilege.repository');
const access = require('../services/access');

const unauthenticated = (res) => res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Please sign in.' } });

function readSession(req) {
  const token = req.cookies?.[config.auth.cookieName];
  return token ? verifyToken(token) : null;
}

/**
 * The signed-in user for a valid token, or null. Re-reads the database so deactivation, a role change or a
 * password reset takes effect at once rather than when the 8-hour token expires.
 */
async function loadSessionUser(session) {
  const profile = await users.findProfileById(Number(session.sub));
  if (!profile || !profile.isActive || sessionPredatesPassword(session, profile)) return null;
  profile.access = await privileges.getAccess(profile.id);
  profile.isSystemAdmin = profile.access.systemAdmin;
  // Codes held at any hospital: used only to decide which screens to show; each action checks its hospital.
  profile.privileges = access.anywhereList(profile.access);
  return profile;
}

/** For API routes: 401 JSON when there is no valid session. Sets req.session and req.user. */
function requireAuth(req, res, next) {
  const session = readSession(req);
  if (!session) return unauthenticated(res);
  loadSessionUser(session)
    .then((profile) => {
      if (!profile) return unauthenticated(res);
      req.session = session;
      req.user = profile;
      next();
    })
    .catch(next);
}

/** For HTML pages: redirect to the sign-in page when there is no valid session. */
function requirePageAuth(req, res, next) {
  const session = readSession(req);
  if (!session) return res.redirect('/');
  loadSessionUser(session)
    .then((profile) => {
      if (!profile) return res.redirect('/');
      req.session = session;
      req.user = profile;
      next();
    })
    .catch(next);
}

const forbidden = (res) =>
  res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You do not have the privilege for this action.' } });

/**
 * Route guard: the user must hold at least one of the privileges at some hospital. This only decides whether
 * the screen is reachable; handlers then check the privilege at the specific hospital(s) involved.
 * Privileges are re-read from the database on every request, so a change applies at the user's next click.
 */
function requirePrivilege(...codes) {
  return (req, res, next) => (codes.some((c) => access.canAnywhere(req.user?.access, c)) ? next() : forbidden(res));
}

/** Route guard for system-wide actions (role definitions, imaging centers, new hospitals). */
function requireSystemAdmin(req, res, next) {
  if (req.user?.access?.systemAdmin) return next();
  return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only a system administrator can do this.' } });
}

module.exports = { readSession, requireAuth, requirePageAuth, requirePrivilege, requireSystemAdmin };

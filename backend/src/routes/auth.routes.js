'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const authService = require('../services/auth.service');
const updateCheck = require('../services/update-check.service');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');
const { serverTimeZone } = require('../utils/server-time');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    error: { code: 'RATE_LIMITED', message: 'Too many sign-in attempts. Please wait a few minutes and try again.' },
  },
});

function cookieOptions(req) {
  return {
    httpOnly: true,
    sameSite: 'strict',
    secure: req.secure,
    path: '/',
  };
}

router.post(
  '/login',
  loginLimiter,
  asyncHandler(async (req, res) => {
    const { username, password } = req.body || {};
    const profile = await authService.authenticate(username, password, {
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });
    res.cookie(config.auth.cookieName, authService.issueToken(profile), {
      ...cookieOptions(req),
      maxAge: config.auth.sessionHours * 60 * 60 * 1000,
    });
    updateCheck.checkOnLogin();
    const { passwordChangedAt, ...user } = profile;
    res.json({ user });
  })
);

router.post('/logout', (req, res) => {
  res.clearCookie(config.auth.cookieName, cookieOptions(req));
  res.status(204).end();
});

router.get('/me', requireAuth, (req, res) => {
  const { passwordChangedAt, access, ...user } = req.user;
  // privilegesByHospital lets the browser show only the buttons that will work at each hospital.
  res.json({ user: { ...user, privilegesByHospital: access.byHospital }, session: { expiresAt: new Date(req.session.exp * 1000) }, server: { timeZone: serverTimeZone() } });
});

// Any signed-in user can change their own password. Other sessions of this user are signed out;
// this one gets a fresh token so the user stays signed in here.
router.post(
  '/change-password',
  loginLimiter,
  requireAuth,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    const profile = await authService.changeOwnPassword(req.user.id, currentPassword, newPassword);
    res.cookie(config.auth.cookieName, authService.issueToken(profile), {
      ...cookieOptions(req),
      maxAge: config.auth.sessionHours * 60 * 60 * 1000,
    });
    res.json({ changed: true });
  })
);

module.exports = router;

'use strict';
const express = require('express');
const { db } = require('../db');
const config = require('../config');
const v = require('../lib/validate');
const { badRequest, unauthorized, conflict } = require('../lib/errors');
const auth = require('../lib/auth');
const { wrap, rateLimit, audit } = require('../lib/http');
const t = require('../lib/time');
const outbox = require('../services/outbox');

const router = express.Router();

const loginLimiter = rateLimit({ name: 'login', limit: 12, windowSeconds: 900 });
const registerLimiter = rateLimit({ name: 'register', limit: 6, windowSeconds: 3600 });

function publicUser(u) {
  return { id: u.id, role: u.role, name: u.full_name, email: u.email };
}

function issueSession(res, user) {
  const { token, expiresAt } = auth.signToken({ sub: user.id, role: user.role });
  auth.setSessionCookie(res, token);
  return { token, expiresAt };
}

/**
 * Self-registration creates patients only. Doctor and admin accounts are made
 * by an admin — otherwise anyone could POST role:"admin" and own the clinic.
 */
router.post('/register', registerLimiter, wrap(async (req, res) => {
  const name = v.str(req.body.name, 'Name', { min: 2, max: 120 });
  const { raw, norm } = v.email(req.body.email);
  const password = v.password(req.body.password);
  const phone = v.str(req.body.phone, 'Phone', { required: false, max: 24 });
  const dob = v.str(req.body.dateOfBirth, 'Date of birth', { required: false, max: 10 });
  if (dob && !t.isValidLocalDate(dob)) throw badRequest('Date of birth must look like 1994-03-08.');
  if (dob && dob > t.todayLocal()) throw badRequest('Date of birth cannot be in the future.');

  const existing = db.prepare('SELECT id FROM users WHERE email_norm = ?').get(norm);
  if (existing) throw conflict('An account already uses that email address.');

  const now = t.nowIso();
  const info = db.prepare(
    `INSERT INTO users (role, full_name, email, email_norm, password_hash, phone, date_of_birth, created_at, updated_at)
     VALUES ('patient', ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(name, raw, norm, auth.hashPassword(password), phone, dob, now, now);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  const session = issueSession(res, user);
  audit(req, 'user.register', 'user', user.id, { role: 'patient' });
  res.status(201).json({ user: publicUser(user), expiresAt: session.expiresAt });
}));

router.post('/login', loginLimiter, wrap(async (req, res) => {
  const { norm } = v.email(req.body.email);
  const password = v.str(req.body.password, 'Password', { min: 1, max: 200, trim: false });
  const user = db.prepare('SELECT * FROM users WHERE email_norm = ?').get(norm);

  // Same message and roughly the same work whether the account exists or not:
  // no user enumeration through timing or wording.
  const genericFail = unauthorized('Email or password is incorrect.');
  if (!user) {
    auth.verifyPassword(password, 'scrypt$16384$AAAA$AAAA');
    throw genericFail;
  }
  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    throw unauthorized(`Too many failed attempts. Try again after ${t.humanLabel(user.locked_until)}.`);
  }
  if (!user.is_active) throw unauthorized('That account is not active. Contact the clinic.');

  if (!auth.verifyPassword(password, user.password_hash)) {
    const failed = user.failed_logins + 1;
    const lock = failed >= config.auth.maxFailedLogins
      ? new Date(Date.now() + config.auth.lockoutMinutes * 60000).toISOString()
      : null;
    db.prepare('UPDATE users SET failed_logins = ?, locked_until = ?, updated_at = ? WHERE id = ?')
      .run(lock ? 0 : failed, lock, t.nowIso(), user.id);
    audit(req, 'user.login_failed', 'user', user.id, { attempts: failed });
    throw genericFail;
  }

  db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
    .run(t.nowIso(), user.id);
  const session = issueSession(res, user);
  audit(req, 'user.login', 'user', user.id);
  res.json({ user: publicUser(user), expiresAt: session.expiresAt });
}));

router.post('/logout', wrap(async (req, res) => {
  if (req.user) {
    auth.revokeToken(req.user.jti, new Date(req.user.tokenExp * 1000).toISOString());
    audit(req, 'user.logout', 'user', req.user.id);
  }
  auth.clearSessionCookie(res);
  res.json({ ok: true });
}));

router.get('/session', wrap(async (req, res) => {
  if (!req.user) return res.json({ user: null });
  res.json({
    user: publicUser({ id: req.user.id, role: req.user.role, full_name: req.user.full_name, email: req.user.email }),
    clinic: {
      name: config.clinic.name,
      timezone: config.clinic.timezone,
      holdSeconds: config.clinic.holdSeconds,
      minLeadMinutes: config.clinic.minLeadMinutes,
      maxAdvanceDays: config.clinic.maxAdvanceDays,
    },
    integrations: {
      googleCalendar: config.google.enabled,
      llmProvider: config.llm.provider,
      email: config.mail.transport,
    },
  });
}));

router.post('/password', auth.requireAuth, wrap(async (req, res) => {
  const current = v.str(req.body.currentPassword, 'Current password', { min: 1, max: 200, trim: false });
  const next = v.password(req.body.newPassword, 'New password');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!auth.verifyPassword(current, user.password_hash)) throw unauthorized('Current password is incorrect.');
  if (current === next) throw badRequest('The new password must be different.');

  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(auth.hashPassword(next), t.nowIso(), user.id);
  // Changing a password ends every session, including the attacker's.
  auth.revokeToken(req.user.jti, new Date(req.user.tokenExp * 1000).toISOString());
  auth.clearSessionCookie(res);
  const tx = db.transaction(() => {
    outbox.enqueue('email', 'password_changed', `email:pwd:${user.id}:${Date.now()}`, {
      to: user.email, template: 'password_changed', data: { email: user.email, at: t.nowIso() },
    });
  });
  tx();
  audit(req, 'user.password_changed', 'user', user.id);
  res.json({ ok: true, message: 'Password changed. Sign in again.' });
}));

module.exports = router;

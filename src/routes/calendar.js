'use strict';
const express = require('express');
const { db } = require('../db');
const config = require('../config');
const v = require('../lib/validate');
const t = require('../lib/time');
const { badRequest } = require('../lib/errors');
const { requireAuth } = require('../lib/auth');
const { wrap, audit } = require('../lib/http');
const calendar = require('../services/calendar');
const booking = require('../services/booking');
const outbox = require('../services/outbox');

const router = express.Router();

router.get('/status', requireAuth, wrap(async (req, res) => {
  res.json(calendar.connectionInfo(req.user.id));
}));

router.get('/google/connect', requireAuth, wrap(async (req, res) => {
  res.json({ url: calendar.buildAuthUrl(req.user.id) });
}));

/**
 * OAuth callback. The `state` value is single-use and tied to the user who
 * started the flow — without it, an attacker can link their own Google account
 * to someone else's session.
 */
router.get('/google/callback', wrap(async (req, res) => {
  const error = req.query.error;
  if (error) {
    return res.redirect(`/app#/settings?calendar=denied&reason=${encodeURIComponent(String(error).slice(0, 40))}`);
  }
  const code = v.str(req.query.code, 'code', { max: 512 });
  const state = v.str(req.query.state, 'state', { max: 120 });
  const userId = calendar.consumeState(state);
  if (!userId) return res.redirect('/app#/settings?calendar=expired');

  await calendar.exchangeCode(code, userId);
  audit(req, 'calendar.connected', 'user', userId);

  // Backfill: push every upcoming appointment into the freshly linked calendar.
  const upcoming = db
    .prepare(
      `SELECT a.id, a.public_id, a.patient_id, a.doctor_id FROM appointments a
       WHERE a.status = 'booked' AND a.starts_at > ? AND (a.patient_id = ? OR a.doctor_id = ?)`
    )
    .all(t.nowIso(), userId, userId);
  const tx = db.transaction(() => {
    for (const a of upcoming) {
      outbox.enqueue('calendar', 'calendar_upsert', `cal:upsert:${a.public_id}:${userId}:backfill`, {
        appointmentId: a.id,
        userId,
        role: a.patient_id === userId ? 'patient' : 'doctor',
      });
    }
  });
  tx();

  res.redirect('/app#/settings?calendar=connected');
}));

router.post('/google/disconnect', requireAuth, wrap(async (req, res) => {
  calendar.disconnect(req.user.id);
  audit(req, 'calendar.disconnected', 'user', req.user.id);
  res.json({ ok: true });
}));

/** Works whether or not Google is connected — the always-available fallback. */
router.get('/:ref.ics', requireAuth, wrap(async (req, res) => {
  const ref = v.str(req.params.ref, 'Reference', { max: 20 });
  const appt = booking.byPublicId(ref);
  booking.assertVisible(appt, req.user);
  if (appt.status === 'cancelled') throw badRequest('That appointment was cancelled.');
  const role = appt.patientId === req.user.id ? 'patient' : 'doctor';
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${config.clinic.name.replace(/\W+/g, '-')}-${ref}.ics"`);
  res.send(calendar.buildIcs(appt, role));
}));

module.exports = router;

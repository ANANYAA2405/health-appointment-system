'use strict';
const express = require('express');
const { db } = require('../db');
const config = require('../config');
const v = require('../lib/validate');
const t = require('../lib/time');
const { badRequest, conflict, notFound } = require('../lib/errors');
const authLib = require('../lib/auth');
const { wrap, audit } = require('../lib/http');
const slots = require('../services/slots');
const leave = require('../services/leave');
const outbox = require('../services/outbox');

const router = express.Router();
router.use(authLib.requireAuth, authLib.requireRole('admin'));

const WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseHours(input) {
  if (!Array.isArray(input)) throw badRequest('Working hours must be a list.');
  if (input.length > 40) throw badRequest('That is too many working-hour blocks.');
  const parsed = input.map((h, i) => {
    const weekday = v.int(h.weekday, `Block ${i + 1} weekday`, { min: 0, max: 6 });
    const start = t.hhmmToMinutes(h.start);
    const end = t.hhmmToMinutes(h.end);
    if (start === null || end === null) throw badRequest(`Block ${i + 1} needs times like 09:00.`);
    if (end <= start) throw badRequest(`${WEEK[weekday]} block ${i + 1} ends before it starts.`);
    return { weekday, start, end };
  });
  // Overlapping blocks would generate duplicate slots on the same instant.
  const byDay = new Map();
  for (const b of parsed) {
    const list = byDay.get(b.weekday) || [];
    for (const other of list) {
      if (b.start < other.end && b.end > other.start) {
        throw badRequest(`Two ${WEEK[b.weekday]} blocks overlap. Merge them.`);
      }
    }
    list.push(b);
    byDay.set(b.weekday, list);
  }
  return parsed;
}

/* -------------------------------- doctors --------------------------------- */

router.get('/doctors', wrap(async (_req, res) => {
  const doctors = db
    .prepare(
      `SELECT d.user_id AS id, u.full_name, u.email, u.is_active, d.specialisation, d.qualification,
              d.slot_minutes, d.buffer_minutes, d.consult_fee, d.room, d.accepting, d.bio
       FROM doctor_profiles d JOIN users u ON u.id = d.user_id ORDER BY u.full_name`
    )
    .all();
  const hours = db.prepare('SELECT * FROM doctor_hours ORDER BY weekday, start_min').all();
  res.json({
    doctors: doctors.map((d) => ({
      ...d,
      hours: hours
        .filter((h) => h.doctor_id === d.id)
        .map((h) => ({ weekday: h.weekday, start: t.minutesToHHMM(h.start_min), end: t.minutesToHHMM(h.end_min) })),
      upcomingLeave: leave.list(d.id, { from: t.todayLocal() }).slice(0, 10),
    })),
  });
}));

router.post('/doctors', wrap(async (req, res) => {
  const name = v.str(req.body.name, 'Name', { min: 2, max: 120 });
  const { raw, norm } = v.email(req.body.email);
  const password = v.password(req.body.password);
  const specialisation = v.str(req.body.specialisation, 'Specialisation', { min: 2, max: 80 });
  const qualification = v.str(req.body.qualification, 'Qualification', { required: false, max: 120 });
  const bio = v.str(req.body.bio, 'Bio', { required: false, max: 800 });
  const slotMinutes = v.int(req.body.slotMinutes, 'Slot length', { min: 5, max: 240 });
  const bufferMinutes = v.int(req.body.bufferMinutes, 'Buffer', { required: false, fallback: 0, min: 0, max: 60 });
  const consultFee = v.int(req.body.consultFee, 'Fee', { required: false, fallback: 0, min: 0, max: 1000000 });
  const room = v.str(req.body.room, 'Room', { required: false, max: 40 });
  const hours = parseHours(req.body.hours || []);
  if (!hours.length) throw badRequest('Give the doctor at least one working-hour block.');

  if (db.prepare('SELECT id FROM users WHERE email_norm = ?').get(norm)) {
    throw conflict('An account already uses that email address.');
  }

  const now = t.nowIso();
  const tx = db.transaction(() => {
    const userId = db
      .prepare(
        `INSERT INTO users (role, full_name, email, email_norm, password_hash, created_at, updated_at)
         VALUES ('doctor', ?, ?, ?, ?, ?, ?)`
      )
      .run(name, raw, norm, authLib.hashPassword(password), now, now).lastInsertRowid;
    db.prepare(
      `INSERT INTO doctor_profiles
         (user_id, specialisation, qualification, bio, slot_minutes, buffer_minutes, consult_fee, room, accepting, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(userId, specialisation, qualification, bio, slotMinutes, bufferMinutes, consultFee, room, now, now);
    const stmt = db.prepare('INSERT INTO doctor_hours (doctor_id, weekday, start_min, end_min) VALUES (?, ?, ?, ?)');
    for (const h of hours) stmt.run(userId, h.weekday, h.start, h.end);
    return userId;
  });

  const id = tx.immediate();
  audit(req, 'doctor.create', 'doctor', id, { specialisation });
  res.status(201).json({ doctorId: id });
}));

router.patch('/doctors/:id', wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Doctor', { min: 1 });
  const doctor = db.prepare('SELECT * FROM doctor_profiles WHERE user_id = ?').get(id);
  if (!doctor) throw notFound('That doctor does not exist.');

  const fields = {};
  if (req.body.specialisation !== undefined) fields.specialisation = v.str(req.body.specialisation, 'Specialisation', { min: 2, max: 80 });
  if (req.body.qualification !== undefined) fields.qualification = v.str(req.body.qualification, 'Qualification', { required: false, max: 120 });
  if (req.body.bio !== undefined) fields.bio = v.str(req.body.bio, 'Bio', { required: false, max: 800 });
  if (req.body.consultFee !== undefined) fields.consult_fee = v.int(req.body.consultFee, 'Fee', { min: 0, max: 1000000 });
  if (req.body.room !== undefined) fields.room = v.str(req.body.room, 'Room', { required: false, max: 40 });
  if (req.body.accepting !== undefined) fields.accepting = req.body.accepting ? 1 : 0;

  const changingGrid = req.body.slotMinutes !== undefined || req.body.bufferMinutes !== undefined || req.body.hours !== undefined;
  let futureBooked = 0;
  if (changingGrid) {
    futureBooked = db
      .prepare("SELECT COUNT(*) AS n FROM appointments WHERE doctor_id = ? AND status IN ('booked','held') AND starts_at > ?")
      .get(id, t.nowIso()).n;
    // Changing the grid does not move existing appointments — they stay exactly
    // where they are. The admin is told so they are not surprised by a day that
    // shows both old and new slot boundaries.
    if (futureBooked && !req.body.acknowledgeExistingBookings) {
      throw conflict(
        `${futureBooked} future appointment(s) already sit on the current schedule. They will keep their original times. Re-send with acknowledgeExistingBookings: true.`,
        { futureBooked }
      );
    }
    if (req.body.slotMinutes !== undefined) fields.slot_minutes = v.int(req.body.slotMinutes, 'Slot length', { min: 5, max: 240 });
    if (req.body.bufferMinutes !== undefined) fields.buffer_minutes = v.int(req.body.bufferMinutes, 'Buffer', { min: 0, max: 60 });
  }

  const hours = req.body.hours !== undefined ? parseHours(req.body.hours) : null;

  const tx = db.transaction(() => {
    if (Object.keys(fields).length) {
      const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
      db.prepare(`UPDATE doctor_profiles SET ${sets}, updated_at = ? WHERE user_id = ?`)
        .run(...Object.values(fields), t.nowIso(), id);
    }
    if (hours) {
      db.prepare('DELETE FROM doctor_hours WHERE doctor_id = ?').run(id);
      const stmt = db.prepare('INSERT INTO doctor_hours (doctor_id, weekday, start_min, end_min) VALUES (?, ?, ?, ?)');
      for (const h of hours) stmt.run(id, h.weekday, h.start, h.end);
    }
  });
  tx.immediate();
  audit(req, 'doctor.update', 'doctor', id, { fields: Object.keys(fields), hours: Boolean(hours) });
  res.json({ ok: true, keptOnOldGrid: futureBooked });
}));

router.post('/doctors/:id/deactivate', wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Doctor', { min: 1 });
  const upcoming = db
    .prepare("SELECT COUNT(*) AS n FROM appointments WHERE doctor_id = ? AND status = 'booked' AND starts_at > ?")
    .get(id, t.nowIso()).n;
  if (upcoming && !req.body.acknowledgeExistingBookings) {
    throw conflict(`${upcoming} upcoming appointment(s) still exist. Cancel or reassign them, or re-send with acknowledgeExistingBookings: true.`, { upcoming });
  }
  db.prepare("UPDATE doctor_profiles SET accepting = 0, updated_at = ? WHERE user_id = ?").run(t.nowIso(), id);
  db.prepare('UPDATE users SET is_active = 0, updated_at = ? WHERE id = ?').run(t.nowIso(), id);
  audit(req, 'doctor.deactivate', 'doctor', id, { upcoming });
  res.json({ ok: true, upcoming });
}));

/* --------------------------------- leave ---------------------------------- */

router.get('/doctors/:id/leave', wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Doctor', { min: 1 });
  res.json({ leave: leave.list(id, { from: v.str(req.query.from, 'From', { required: false, max: 10 }) }) });
}));

router.post('/doctors/:id/leave/preview', wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Doctor', { min: 1 });
  const date = v.str(req.body.date, 'Date', { max: 10 });
  const startMin = req.body.start ? t.hhmmToMinutes(req.body.start) : null;
  const endMin = req.body.end ? t.hhmmToMinutes(req.body.end) : null;
  res.json(leave.preview({ doctorId: id, date, startMin, endMin }));
}));

router.post('/doctors/:id/leave', wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Doctor', { min: 1 });
  const date = v.str(req.body.date, 'Date', { max: 10 });
  const reason = v.str(req.body.reason, 'Reason', { required: false, max: 200 });
  const startMin = req.body.start ? t.hhmmToMinutes(req.body.start) : null;
  const endMin = req.body.end ? t.hhmmToMinutes(req.body.end) : null;
  const result = leave.apply({
    actor: req.user, doctorId: id, date, startMin, endMin, reason,
    confirmAffected: Boolean(req.body.confirmAffected),
  });
  audit(req, 'leave.apply', 'doctor', id, { date, cancelled: result.cancelled });
  res.status(201).json(result);
}));

router.delete('/leave/:leaveId', wrap(async (req, res) => {
  const leaveId = v.int(req.params.leaveId, 'Leave', { min: 1 });
  const result = leave.remove({ leaveId });
  audit(req, 'leave.remove', 'leave', leaveId);
  res.json(result);
}));

/* --------------------------- reliability + people -------------------------- */

/**
 * The delivery ledger. Notification reliability is usually invisible until a
 * patient says "I never got the email"; here it is a first-class screen with a
 * retry button for anything dead-lettered.
 */
router.get('/reliability', wrap(async (_req, res) => {
  const summaries = db
    .prepare("SELECT kind, status, COUNT(*) AS n FROM ai_summaries GROUP BY kind, status")
    .all();
  const doses = db
    .prepare("SELECT status, COUNT(*) AS n FROM med_reminders GROUP BY status")
    .all();
  res.json({
    outbox: outbox.stats(),
    recent: outbox.recent(60),
    summaries,
    doses,
    integrations: {
      email: config.mail.transport === 'smtp' ? `smtp:${config.mail.host}` : `file:${config.mail.outDir}`,
      googleCalendar: config.google.enabled ? 'configured' : 'not configured',
      llm: `${config.llm.provider}${config.llm.provider === 'mock' ? ' (offline demo)' : `:${config.llm.model}`}`,
    },
  });
}));

router.post('/outbox/:id/retry', wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Job', { min: 1 });
  const changed = outbox.retryDead(id);
  if (!changed) throw notFound('That job is not retryable.');
  audit(req, 'outbox.retry', 'outbox', id);
  res.json({ ok: true });
}));

router.get('/audit', wrap(async (req, res) => {
  const limit = v.int(req.query.limit, 'Limit', { required: false, fallback: 100, min: 1, max: 500 });
  res.json({
    entries: db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit),
  });
}));

router.get('/stats', wrap(async (_req, res) => {
  const today = t.todayLocal();
  res.json({
    today,
    patients: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'patient'").get().n,
    doctors: db.prepare("SELECT COUNT(*) AS n FROM doctor_profiles").get().n,
    todayBooked: db.prepare("SELECT COUNT(*) AS n FROM appointments WHERE local_date = ? AND status IN ('booked','completed')").get(today).n,
    activeHolds: db.prepare("SELECT COUNT(*) AS n FROM appointments WHERE status = 'held'").get().n,
    upcoming: db.prepare("SELECT COUNT(*) AS n FROM appointments WHERE status = 'booked' AND starts_at > ?").get(t.nowIso()).n,
    urgentToday: db.prepare(
      `SELECT COUNT(*) AS n FROM ai_summaries s JOIN appointments a ON a.id = s.appointment_id
       WHERE s.kind = 'pre_visit' AND s.urgency = 'High' AND a.local_date = ? AND a.status = 'booked'`
    ).get(today).n,
  });
}));

module.exports = router;

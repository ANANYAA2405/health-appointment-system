'use strict';
/**
 * Doctor leave.
 *
 * Marking leave on a day that already has bookings is the messy case the brief
 * calls out. The rule here: leave is never applied silently. The admin sees
 * exactly who is affected first, and applying it cancels those appointments,
 * withdraws their calendar events and reminders, and emails each patient the
 * nearest alternative slots — all in one transaction.
 */
const { db, txImmediate } = require('../db');
const t = require('../lib/time');
const { badRequest, conflict, notFound } = require('../lib/errors');
const slots = require('./slots');
const booking = require('./booking');
const outbox = require('./outbox');
const config = require('../config');

function parseRange(startMin, endMin) {
  const hasStart = startMin !== null && startMin !== undefined;
  const hasEnd = endMin !== null && endMin !== undefined;
  if (hasStart !== hasEnd) throw badRequest('Give both a start and an end time, or neither for a full day.');
  if (!hasStart) return { startMin: null, endMin: null };
  if (endMin <= startMin) throw badRequest('Leave must end after it starts.');
  return { startMin, endMin };
}

function affectedAppointments(doctorId, date, startMin, endMin) {
  const rows = db
    .prepare(
      `SELECT a.id, a.public_id, a.starts_at, a.ends_at, a.local_start_min, a.status,
              u.full_name AS patient_name, u.email AS patient_email
       FROM appointments a JOIN users u ON u.id = a.patient_id
       WHERE a.doctor_id = ? AND a.local_date = ? AND a.status IN ('held','booked')
       ORDER BY a.starts_at`
    )
    .all(doctorId, date);
  if (startMin == null) return rows;
  return rows.filter((r) => {
    const dur = Math.round((new Date(r.ends_at) - new Date(r.starts_at)) / 60000);
    return r.local_start_min < endMin && r.local_start_min + dur > startMin;
  });
}

/** Nearest open slots after a given date, used to make the cancellation email useful. */
function suggestAlternatives(doctorId, fromDate, limit = 3, days = 10) {
  const out = [];
  let cursor = fromDate;
  for (let i = 0; i < days && out.length < limit; i += 1) {
    cursor = t.addDaysLocal(cursor, i === 0 ? 1 : 1);
    let day;
    try {
      day = slots.availability(doctorId, cursor);
    } catch {
      break;
    }
    for (const s of day.slots) {
      if (s.state === 'open') {
        out.push(s.startsAt);
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

function preview({ doctorId, date, startMin = null, endMin = null }) {
  if (!t.isValidLocalDate(date)) throw badRequest('Use a date in YYYY-MM-DD form.');
  slots.getDoctor(doctorId);
  const range = parseRange(startMin, endMin);
  const affected = affectedAppointments(doctorId, date, range.startMin, range.endMin);
  return {
    doctorId,
    date,
    range,
    affectedCount: affected.length,
    affected: affected.map((a) => ({
      publicId: a.public_id,
      patientName: a.patient_name,
      startsAt: a.starts_at,
      label: t.humanLabel(a.starts_at),
      status: a.status,
    })),
    alternatives: affected.length ? suggestAlternatives(doctorId, date) : [],
  };
}

function apply({ actor, doctorId, date, startMin = null, endMin = null, reason, confirmAffected = false }) {
  if (!t.isValidLocalDate(date)) throw badRequest('Use a date in YYYY-MM-DD form.');
  const doctor = slots.getDoctor(doctorId);
  const range = parseRange(startMin, endMin);

  if (date < t.todayLocal()) throw badRequest('Leave cannot be recorded for a date in the past.');

  const affected = affectedAppointments(doctorId, date, range.startMin, range.endMin);
  if (affected.length && !confirmAffected) {
    // Force the admin to look at the damage before doing it.
    throw conflict(
      `${affected.length} booked appointment(s) fall inside this leave. Re-send with confirmAffected: true to cancel and notify them.`,
      { affectedCount: affected.length, affected: affected.map((a) => a.public_id) }
    );
  }

  const run = txImmediate(() => {
    const now = t.nowIso();
    try {
      db.prepare(
        `INSERT INTO doctor_leave (doctor_id, leave_date, start_min, end_min, reason, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(doctorId, date, range.startMin, range.endMin, reason || null, actor.id, now);
    } catch (err) {
      if (String(err.code || '').startsWith('SQLITE_CONSTRAINT')) {
        throw conflict('That leave entry already exists.');
      }
      throw err;
    }

    for (const appt of affected) {
      db.prepare(
        `UPDATE appointments SET status = 'cancelled', cancel_reason = ?, cancelled_by = ?, updated_at = ?
         WHERE id = ? AND status IN ('held','booked')`
      ).run(`Doctor unavailable — ${reason || 'leave'}`, actor.id, now, appt.id);
    }

    // Alternatives are computed after the leave row exists, so we never suggest
    // a slot on the day we just closed.
    const alternatives = affected.length ? suggestAlternatives(doctorId, date) : [];
    for (const appt of affected) {
      if (appt.status !== 'booked') continue;
      booking.enqueueCancellationNotifications(appt.id, {
        reason: reason || 'Doctor unavailable',
        template: 'leave_conflict',
        extra: { date, suggestions: alternatives, link: `${config.publicUrl}/app#/book?doctor=${doctorId}` },
      });
    }

    return { cancelled: affected.length, alternatives };
  });

  const result = run();
  return {
    doctorId,
    doctorName: doctor.full_name,
    date,
    range,
    cancelled: result.cancelled,
    alternatives: result.alternatives,
    notified: affected.filter((a) => a.status === 'booked').map((a) => a.patient_email),
  };
}

function remove({ leaveId }) {
  const row = db.prepare('SELECT * FROM doctor_leave WHERE id = ?').get(leaveId);
  if (!row) throw notFound('That leave entry does not exist.');
  db.prepare('DELETE FROM doctor_leave WHERE id = ?').run(leaveId);
  // Cancelled appointments are intentionally NOT resurrected: those patients
  // have already been told it is off and may have rebooked elsewhere.
  return { removed: true, date: row.leave_date, doctorId: row.doctor_id };
}

function list(doctorId, { from, to } = {}) {
  const params = [doctorId];
  let where = 'doctor_id = ?';
  if (from) { where += ' AND leave_date >= ?'; params.push(from); }
  if (to) { where += ' AND leave_date <= ?'; params.push(to); }
  return db
    .prepare(`SELECT * FROM doctor_leave WHERE ${where} ORDER BY leave_date LIMIT 400`)
    .all(...params)
    .map((r) => ({
      id: r.id,
      date: r.leave_date,
      startMin: r.start_min,
      endMin: r.end_min,
      label: r.start_min == null ? 'Full day' : `${t.minutesToHHMM(r.start_min)}–${t.minutesToHHMM(r.end_min)}`,
      reason: r.reason,
    }));
}

module.exports = { preview, apply, remove, list, suggestAlternatives, affectedAppointments };

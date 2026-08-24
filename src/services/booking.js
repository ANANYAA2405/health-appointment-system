'use strict';
/**
 * Booking.
 *
 * Two-phase by design: HOLD then CONFIRM.
 *   - Hold takes the slot atomically (unique index) and starts a visible timer.
 *   - The patient then fills the symptom form without racing anyone.
 *   - Confirm flips held -> booked and enqueues notifications in the same commit.
 * A one-shot "submit everything at once" booking form means the patient types a
 * symptom history for ninety seconds and then loses the slot. That is the single
 * most common real-world complaint about clinic booking flows.
 */
const crypto = require('crypto');
const { db, txImmediate, isUniqueViolation } = require('../db');
const config = require('../config');
const t = require('../lib/time');
const { badRequest, conflict, notFound, forbidden, gone } = require('../lib/errors');
const slots = require('./slots');
const outbox = require('./outbox');
const calendar = require('./calendar');

const LIVE = ['held', 'booked', 'completed', 'no_show'];

function publicId() {
  // Human-readable, unguessable, no ambiguous characters (no O/0, I/1).
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

const link = (publicRef) => `${config.publicUrl}/app#/appointment/${publicRef}`;

function hydrate(row) {
  if (!row) return null;
  return {
    id: row.id,
    publicId: row.public_id,
    doctorId: row.doctor_id,
    doctorName: row.doctor_name,
    doctorEmail: row.doctor_email,
    specialisation: row.specialisation,
    room: row.room,
    patientId: row.patient_id,
    patientName: row.patient_name,
    patientEmail: row.patient_email,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    localDate: row.local_date,
    status: row.status,
    holdExpiresAt: row.hold_expires_at,
    reason: row.reason,
    cancelReason: row.cancel_reason,
    createdAt: row.created_at,
    label: t.humanLabel(row.starts_at),
  };
}

const SELECT_APPT = `
  SELECT a.*, du.full_name AS doctor_name, du.email AS doctor_email,
         dp.specialisation, dp.room,
         pu.full_name AS patient_name, pu.email AS patient_email
  FROM appointments a
  JOIN users du ON du.id = a.doctor_id
  JOIN doctor_profiles dp ON dp.user_id = a.doctor_id
  JOIN users pu ON pu.id = a.patient_id`;

function byPublicId(ref) {
  return hydrate(db.prepare(`${SELECT_APPT} WHERE a.public_id = ?`).get(ref));
}
function byId(id) {
  return hydrate(db.prepare(`${SELECT_APPT} WHERE a.id = ?`).get(id));
}

/** Ownership check. Admins see everything; nobody else sees another patient's record. */
function assertVisible(appt, user) {
  if (!appt) throw notFound('That appointment does not exist.');
  if (user.role === 'admin') return appt;
  if (user.role === 'doctor' && appt.doctorId === user.id) return appt;
  if (user.role === 'patient' && appt.patientId === user.id) return appt;
  // Deliberately 404, not 403: a 403 confirms the reference exists.
  throw notFound('That appointment does not exist.');
}

/** Frees holds whose timer ran out. Idempotent, safe to call from anywhere. */
function reapExpiredHolds() {
  const now = t.nowIso();
  const res = db
    .prepare(
      `UPDATE appointments SET status = 'expired', updated_at = ?
       WHERE status = 'held' AND hold_expires_at IS NOT NULL AND hold_expires_at <= ?`
    )
    .run(now, now);
  return res.changes;
}

/* --------------------------------- hold ---------------------------------- */

function holdSlot({ patientId, doctorId, startsAt, reason }) {
  const resolved = slots.resolveSlot(doctorId, startsAt);

  const run = txImmediate(() => {
    reapExpiredHolds();

    const openHolds = db
      .prepare("SELECT COUNT(*) AS n FROM appointments WHERE patient_id = ? AND status = 'held'")
      .get(patientId).n;
    if (openHolds >= config.clinic.maxOpenHoldsPerPatient) {
      throw conflict(`You already have ${openHolds} slots on hold. Finish or release one first.`);
    }
    const active = db
      .prepare("SELECT COUNT(*) AS n FROM appointments WHERE patient_id = ? AND status = 'booked' AND starts_at > ?")
      .get(patientId, t.nowIso()).n;
    if (active >= config.clinic.maxActiveApptsPerPatient) {
      throw conflict('You have reached the limit of upcoming appointments. Cancel one to book another.');
    }
    // Same patient, same doctor, same day, already booked — almost always a
    // mistake rather than an intention.
    const sameDay = db
      .prepare(
        `SELECT public_id FROM appointments
         WHERE patient_id = ? AND doctor_id = ? AND local_date = ? AND status IN ('held','booked')`
      )
      .get(patientId, doctorId, resolved.localDate);
    if (sameDay) {
      throw conflict(`You already have a slot with this doctor on ${resolved.localDate} (${sameDay.public_id}).`);
    }

    const now = t.nowIso();
    const ref = publicId();
    try {
      const info = db
        .prepare(
          `INSERT INTO appointments
             (public_id, doctor_id, patient_id, starts_at, ends_at, local_date, local_start_min,
              status, hold_expires_at, reason, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?)`
        )
        .run(
          ref, doctorId, patientId, resolved.startsAt, resolved.endsAt,
          resolved.localDate, resolved.localStartMin,
          t.isoPlusSeconds(config.clinic.holdSeconds), reason || null, now, now
        );
      return info.lastInsertRowid;
    } catch (err) {
      if (isUniqueViolation(err)) {
        // Lost the race. The database, not a stale read, decided this.
        throw conflict('Someone just took that slot. Pick another time — the grid has refreshed.');
      }
      throw err;
    }
  });

  const id = run();
  return byId(id);
}

function releaseHold({ patientId, ref }) {
  const appt = byPublicId(ref);
  if (!appt) throw notFound('That hold does not exist.');
  if (appt.patientId !== patientId) throw forbidden('That hold is not yours.');
  if (appt.status !== 'held') throw conflict('That slot is no longer on hold.');
  db.prepare("UPDATE appointments SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'held'")
    .run(t.nowIso(), appt.id);
  return { released: true };
}

/* -------------------------------- confirm -------------------------------- */

function confirmHold({ patientId, ref, form }) {
  const existing = byPublicId(ref);
  if (!existing) throw notFound('That hold does not exist.');
  if (existing.patientId !== patientId) throw forbidden('That hold is not yours.');
  if (existing.status === 'booked') return { appointment: existing, alreadyBooked: true };
  if (existing.status !== 'held') throw gone('That hold has expired. Pick a slot again.');
  if (existing.holdExpiresAt && new Date(existing.holdExpiresAt).getTime() <= Date.now()) {
    db.prepare("UPDATE appointments SET status = 'expired', updated_at = ? WHERE id = ?").run(t.nowIso(), existing.id);
    throw gone('That hold has expired. Pick a slot again.');
  }

  const run = txImmediate(() => {
    const fresh = db.prepare("SELECT * FROM appointments WHERE id = ? AND status = 'held'").get(existing.id);
    if (!fresh) throw gone('That hold has expired. Pick a slot again.');

    // Re-check leave: an admin could have marked leave during the hold window.
    const leave = slots.isOnLeave(
      slots.leaveBlocksFor(fresh.doctor_id, fresh.local_date),
      fresh.local_start_min,
      fresh.local_start_min + 1
    );
    if (leave) {
      db.prepare("UPDATE appointments SET status = 'expired', updated_at = ? WHERE id = ?").run(t.nowIso(), fresh.id);
      throw conflict('The doctor was just marked unavailable for that time. Please pick another slot.');
    }

    const now = t.nowIso();
    db.prepare(
      `INSERT INTO symptom_forms
         (appointment_id, complaint, body_areas, severity, duration_text, temperature_c, allergies, current_meds, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(appointment_id) DO UPDATE SET
         complaint=excluded.complaint, body_areas=excluded.body_areas, severity=excluded.severity,
         duration_text=excluded.duration_text, temperature_c=excluded.temperature_c,
         allergies=excluded.allergies, current_meds=excluded.current_meds, notes=excluded.notes`
    ).run(
      fresh.id, form.complaint, JSON.stringify(form.bodyAreas || []), form.severity,
      form.durationText, form.temperatureC, form.allergies, form.currentMeds, form.notes, now
    );

    db.prepare(
      "UPDATE appointments SET status = 'booked', hold_expires_at = NULL, reason = COALESCE(?, reason), updated_at = ? WHERE id = ?"
    ).run(form.complaint.slice(0, 120), now, fresh.id);

    enqueueBookingNotifications(fresh.id);
    return fresh.id;
  });

  const id = run();
  return { appointment: byId(id), alreadyBooked: false };
}

/** All enqueues below assume they run inside a transaction. */
function enqueueBookingNotifications(appointmentId) {
  const appt = byId(appointmentId);
  const payload = {
    appointmentId: appt.id,
    publicId: appt.publicId,
    startsAt: appt.startsAt,
    endsAt: appt.endsAt,
    doctorName: appt.doctorName,
    patientName: appt.patientName,
    specialisation: appt.specialisation,
    room: appt.room,
    link: link(appt.publicId),
  };

  outbox.enqueue('email', 'booking_confirmed', `email:booking:${appt.publicId}:patient`, {
    to: appt.patientEmail, template: 'booking_confirmed', data: payload,
  });
  outbox.enqueue('email', 'booking_doctor_copy', `email:booking:${appt.publicId}:doctor`, {
    to: appt.doctorEmail, template: 'booking_doctor_copy', data: { ...payload, link: link(appt.publicId) },
  });

  // Reminder is scheduled, not sent — the worker will pick it up when due.
  const remindAt = new Date(new Date(appt.startsAt).getTime() - config.clinic.reminderLeadMinutes * 60000);
  if (remindAt.getTime() > Date.now()) {
    outbox.enqueue(
      'email', 'appointment_reminder', `email:reminder:${appt.publicId}`,
      { to: appt.patientEmail, template: 'appointment_reminder', data: payload },
      { delayMs: remindAt.getTime() - Date.now() }
    );
  }

  for (const [userId, role] of [[appt.patientId, 'patient'], [appt.doctorId, 'doctor']]) {
    outbox.enqueue('calendar', 'calendar_upsert', `cal:upsert:${appt.publicId}:${userId}`, {
      appointmentId: appt.id, userId, role,
    });
  }
}

function enqueueCancellationNotifications(appointmentId, { reason, template = 'appointment_cancelled', extra = {} }) {
  const appt = byId(appointmentId);
  const stamp = Date.now();
  const payload = {
    publicId: appt.publicId, startsAt: appt.startsAt, doctorName: appt.doctorName,
    patientName: appt.patientName, reason, link: `${config.publicUrl}/app#/book`, ...extra,
  };
  outbox.enqueue('email', template, `email:cancel:${appt.publicId}:patient:${stamp}`, {
    to: appt.patientEmail, template, data: payload,
  });
  outbox.enqueue('email', 'appointment_cancelled', `email:cancel:${appt.publicId}:doctor:${stamp}`, {
    to: appt.doctorEmail, template: 'appointment_cancelled', data: payload,
  });

  // A reminder for a cancelled appointment is worse than no reminder.
  outbox.cancelPending(`email:reminder:${appt.publicId}`);

  for (const userId of [appt.patientId, appt.doctorId]) {
    outbox.cancelPending(`cal:upsert:${appt.publicId}:${userId}`);
    outbox.enqueue('calendar', 'calendar_delete', `cal:delete:${appt.publicId}:${userId}:${stamp}`, {
      appointmentId: appt.id, userId,
    });
  }
}

/* --------------------------- cancel / reschedule -------------------------- */

function cancelAppointment({ actor, ref, reason }) {
  const appt = byPublicId(ref);
  assertVisible(appt, actor);
  if (appt.status === 'cancelled') return { appointment: appt, alreadyCancelled: true };
  if (appt.status === 'completed') throw conflict('A completed visit cannot be cancelled.');
  if (!['held', 'booked'].includes(appt.status)) throw conflict('That appointment cannot be cancelled.');

  // Patients get a lead-time rule; staff can always cancel (that is the point of staff).
  if (actor.role === 'patient') {
    const minutesAway = (new Date(appt.startsAt).getTime() - Date.now()) / 60000;
    if (minutesAway < 60) {
      throw conflict('Appointments cannot be cancelled online within an hour of the slot. Call the clinic.');
    }
  }

  const run = txImmediate(() => {
    const changed = db
      .prepare(
        `UPDATE appointments SET status = 'cancelled', cancel_reason = ?, cancelled_by = ?, updated_at = ?
         WHERE id = ? AND status IN ('held','booked')`
      )
      .run(reason || 'Cancelled', actor.id, t.nowIso(), appt.id).changes;
    if (!changed) throw conflict('That appointment changed while you were cancelling it. Refresh and try again.');
    if (appt.status === 'booked') {
      enqueueCancellationNotifications(appt.id, { reason: reason || 'Cancelled' });
    }
    return true;
  });

  run();
  return { appointment: byPublicId(ref), alreadyCancelled: false };
}

/**
 * Reschedule = hold the new slot, then cancel the old one, in one transaction.
 * Order matters: if the new slot is gone the patient keeps the old appointment.
 */
function rescheduleAppointment({ actor, ref, startsAt, doctorId }) {
  const appt = byPublicId(ref);
  assertVisible(appt, actor);
  if (appt.status !== 'booked') throw conflict('Only a confirmed appointment can be moved.');
  if (actor.role === 'patient' && new Date(appt.startsAt).getTime() - Date.now() < 60 * 60000) {
    throw conflict('Appointments cannot be moved online within an hour of the slot. Call the clinic.');
  }

  const targetDoctor = doctorId || appt.doctorId;
  const resolved = slots.resolveSlot(targetDoctor, startsAt);
  if (resolved.startsAt === appt.startsAt && targetDoctor === appt.doctorId) {
    throw badRequest('That is the same time as the current appointment.');
  }

  const run = txImmediate(() => {
    reapExpiredHolds();
    const now = t.nowIso();
    const ref2 = publicId();
    let newId;
    try {
      newId = db
        .prepare(
          `INSERT INTO appointments
             (public_id, doctor_id, patient_id, starts_at, ends_at, local_date, local_start_min,
              status, reason, rescheduled_from, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'booked', ?, ?, ?, ?)`
        )
        .run(
          ref2, targetDoctor, appt.patientId, resolved.startsAt, resolved.endsAt,
          resolved.localDate, resolved.localStartMin, appt.reason, appt.id, now, now
        ).lastInsertRowid;
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('That new time was just taken. Your original appointment is untouched.');
      throw err;
    }

    // Carry the intake form across so the doctor keeps the context.
    const form = db.prepare('SELECT * FROM symptom_forms WHERE appointment_id = ?').get(appt.id);
    if (form) {
      db.prepare(
        `INSERT INTO symptom_forms (appointment_id, complaint, body_areas, severity, duration_text,
           temperature_c, allergies, current_meds, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(newId, form.complaint, form.body_areas, form.severity, form.duration_text,
        form.temperature_c, form.allergies, form.current_meds, form.notes, now);
      const pre = db.prepare("SELECT * FROM ai_summaries WHERE appointment_id = ? AND kind = 'pre_visit'").get(appt.id);
      if (pre) {
        db.prepare(
          `INSERT INTO ai_summaries (appointment_id, kind, status, source, model, urgency, urgency_source,
             chief_complaint, questions_json, body_text, schedule_json, followup_json, red_flags_json,
             raw_response, error_text, latency_ms, attempts, created_at, updated_at)
           SELECT ?, kind, status, source, model, urgency, urgency_source, chief_complaint, questions_json,
             body_text, schedule_json, followup_json, red_flags_json, raw_response, error_text,
             latency_ms, attempts, ?, ?
           FROM ai_summaries WHERE id = ?`
        ).run(newId, now, now, pre.id);
      }
    }

    db.prepare(
      `UPDATE appointments SET status = 'cancelled', cancel_reason = 'Rescheduled', cancelled_by = ?, updated_at = ? WHERE id = ?`
    ).run(actor.id, now, appt.id);

    outbox.cancelPending(`email:reminder:${appt.publicId}`);
    for (const userId of [appt.patientId, appt.doctorId]) {
      outbox.cancelPending(`cal:upsert:${appt.publicId}:${userId}`);
      outbox.enqueue('calendar', 'calendar_delete', `cal:delete:${appt.publicId}:${userId}:${Date.now()}`, {
        appointmentId: appt.id, userId,
      });
    }
    enqueueBookingNotifications(newId);
    return newId;
  });

  const newId = run();
  return { appointment: byId(newId), previous: byPublicId(ref) };
}

/* --------------------------------- reads --------------------------------- */

function listForPatient(patientId, { scope = 'all' } = {}) {
  const now = t.nowIso();
  let where = 'a.patient_id = ?';
  const params = [patientId];
  if (scope === 'upcoming') {
    where += " AND a.status IN ('booked','held') AND a.starts_at >= ?";
    params.push(now);
  } else if (scope === 'past') {
    where += " AND (a.status = 'completed' OR (a.status = 'booked' AND a.starts_at < ?))";
    params.push(now);
  } else {
    where += " AND a.status != 'expired'";
  }
  return db.prepare(`${SELECT_APPT} WHERE ${where} ORDER BY a.starts_at DESC LIMIT 200`).all(...params).map(hydrate);
}

function listForDoctor(doctorId, dateStr) {
  const rows = db
    .prepare(`${SELECT_APPT} WHERE a.doctor_id = ? AND a.local_date = ? AND a.status IN ('booked','completed','no_show') ORDER BY a.starts_at`)
    .all(doctorId, dateStr)
    .map(hydrate);
  const summaries = db
    .prepare(
      `SELECT appointment_id, urgency, urgency_source, chief_complaint, status, red_flags_json
       FROM ai_summaries WHERE kind = 'pre_visit'`
    )
    .all();
  const map = new Map(summaries.map((s) => [s.appointment_id, s]));
  return rows.map((r) => {
    const s = map.get(r.id);
    return {
      ...r,
      urgency: s ? s.urgency : null,
      urgencySource: s ? s.urgency_source : null,
      summaryStatus: s ? s.status : 'missing',
      chiefComplaint: s ? s.chief_complaint : r.reason,
      redFlags: s ? JSON.parse(s.red_flags_json || '[]') : [],
    };
  });
}

function getSymptomForm(appointmentId) {
  const row = db.prepare('SELECT * FROM symptom_forms WHERE appointment_id = ?').get(appointmentId);
  if (!row) return null;
  return {
    complaint: row.complaint,
    bodyAreas: JSON.parse(row.body_areas || '[]'),
    severity: row.severity,
    durationText: row.duration_text,
    temperatureC: row.temperature_c,
    allergies: row.allergies,
    currentMeds: row.current_meds,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

module.exports = {
  holdSlot, releaseHold, confirmHold, cancelAppointment, rescheduleAppointment,
  reapExpiredHolds, byPublicId, byId, assertVisible, listForPatient, listForDoctor,
  getSymptomForm, enqueueBookingNotifications, enqueueCancellationNotifications, link,
};

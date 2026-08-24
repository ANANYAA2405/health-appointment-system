'use strict';
/**
 * Post-visit: clinical notes, prescriptions, and the medication reminder ladder.
 *
 * Reminder rows are materialised once, at prescription time, rather than
 * recomputed by a cron expression every minute. That makes each dose an
 * addressable object the patient can tick off, keeps "taken / skipped" history,
 * and means a doctor editing a prescription cannot accidentally re-send doses
 * that already went out.
 */
const { db, txImmediate } = require('../db');
const config = require('../config');
const t = require('../lib/time');
const { badRequest, conflict, notFound } = require('../lib/errors');
const booking = require('./booking');
const outbox = require('./outbox');

/** Sensible default dosing clock — overridable per prescription. */
const DEFAULT_TIMES = {
  1: ['09:00'],
  2: ['09:00', '21:00'],
  3: ['08:00', '14:00', '20:00'],
  4: ['08:00', '12:00', '16:00', '20:00'],
  5: ['07:00', '11:00', '15:00', '19:00', '22:00'],
  6: ['06:00', '10:00', '14:00', '18:00', '21:00', '23:00'],
};

function normaliseTimes(perDay, times) {
  const source = Array.isArray(times) && times.length ? times : DEFAULT_TIMES[perDay];
  const minutes = source.map((x) => t.hhmmToMinutes(x));
  if (minutes.some((m) => m === null)) throw badRequest('Dose times must look like 08:00.');
  const unique = [...new Set(minutes)].sort((a, b) => a - b);
  if (unique.length !== perDay) {
    throw badRequest(`Give exactly ${perDay} distinct dose time(s) for a ${perDay}-times-a-day medicine.`);
  }
  return unique.map(t.minutesToHHMM);
}

/** Builds every dose instant for the course, skipping any already in the past. */
function buildReminderRows(prescriptionId, patientId, startLocalDate, times, durationDays) {
  const rows = [];
  const now = Date.now();
  for (let day = 0; day < durationDays; day += 1) {
    const date = t.addDaysLocal(startLocalDate, day);
    for (const time of times) {
      const minute = t.hhmmToMinutes(time);
      const due = t.localToUtc(date, minute);
      if (due.getTime() <= now) continue;
      rows.push({
        prescription_id: prescriptionId,
        patient_id: patientId,
        due_at: due.toISOString(),
        local_label: t.humanLabel(due),
        status: 'pending',
      });
    }
  }
  return rows;
}

function completeVisit({ actor, ref, diagnosis, clinicalNotes, followupDays, prescriptions }) {
  const appt = booking.byPublicId(ref);
  if (!appt) throw notFound('That appointment does not exist.');
  if (actor.role !== 'admin' && appt.doctorId !== actor.id) {
    throw notFound('That appointment does not exist.');
  }
  if (appt.status === 'cancelled') throw conflict('That appointment was cancelled.');
  if (new Date(appt.startsAt).getTime() > Date.now() + 15 * 60000) {
    throw conflict('Notes can only be filed once the visit has started.');
  }

  const prepared = prescriptions.map((p) => ({ ...p, times: normaliseTimes(p.perDay, p.times) }));

  const run = txImmediate(() => {
    const now = t.nowIso();
    db.prepare(
      `INSERT INTO visit_notes (appointment_id, doctor_id, diagnosis, clinical_notes, followup_days, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(appointment_id) DO UPDATE SET
         diagnosis = excluded.diagnosis, clinical_notes = excluded.clinical_notes,
         followup_days = excluded.followup_days, updated_at = excluded.updated_at`
    ).run(appt.id, actor.id, diagnosis || null, clinicalNotes, followupDays, now, now);

    // Re-filing notes replaces the prescription set. Doses that already fired
    // stay in history; only pending ones are withdrawn.
    const oldRx = db.prepare('SELECT id FROM prescriptions WHERE appointment_id = ?').all(appt.id);
    for (const rx of oldRx) {
      db.prepare("UPDATE med_reminders SET status = 'cancelled' WHERE prescription_id = ? AND status = 'pending'").run(rx.id);
      outbox.cancelPending(`email:med:${rx.id}:`);
    }
    db.prepare('DELETE FROM prescriptions WHERE appointment_id = ?').run(appt.id);

    const startDate = t.localDateOf(new Date());
    let doseCount = 0;
    for (const p of prepared) {
      const rxId = db
        .prepare(
          `INSERT INTO prescriptions
             (appointment_id, patient_id, drug, strength, per_day, times_json, duration_days, with_food, instructions, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(appt.id, appt.patientId, p.drug, p.strength || null, p.perDay,
          JSON.stringify(p.times), p.durationDays, p.withFood || null, p.instructions || null, now)
        .lastInsertRowid;

      const stmt = db.prepare(
        `INSERT OR IGNORE INTO med_reminders (prescription_id, patient_id, due_at, local_label, status)
         VALUES (@prescription_id, @patient_id, @due_at, @local_label, @status)`
      );
      for (const row of buildReminderRows(rxId, appt.patientId, startDate, p.times, p.durationDays)) {
        stmt.run(row);
        doseCount += 1;
      }
    }

    db.prepare("UPDATE appointments SET status = 'completed', updated_at = ? WHERE id = ?").run(now, appt.id);
    return { doseCount };
  });

  const result = run();
  return { appointment: booking.byPublicId(ref), scheduledDoses: result.doseCount };
}

/** Called after the post-visit summary lands, so the email carries real content. */
function enqueueVisitSummaryEmail(appointmentId, summary) {
  const appt = booking.byId(appointmentId);
  if (!appt) return;
  const meds = db.prepare('SELECT * FROM prescriptions WHERE appointment_id = ?').all(appointmentId);
  const tx = db.transaction(() => {
    outbox.enqueue('email', 'visit_summary', `email:summary:${appt.publicId}`, {
      to: appt.patientEmail,
      template: 'visit_summary',
      data: {
        doctorName: appt.doctorName,
        startsAt: appt.startsAt,
        body: [
          summary.summary,
          summary.followup && summary.followup.length ? `\nNext steps:\n- ${summary.followup.join('\n- ')}` : '',
          summary.redFlags && summary.redFlags.length ? `\nCall the clinic if:\n- ${summary.redFlags.join('\n- ')}` : '',
        ].filter(Boolean).join('\n'),
        medications: summary.schedule && summary.schedule.length
          ? summary.schedule
          : meds.map((m) => `${m.drug}${m.strength ? ` ${m.strength}` : ''} — ${m.per_day}x daily for ${m.duration_days} days`),
        link: booking.link(appt.publicId),
      },
    });
  });
  tx();
}

function prescriptionsFor(appointmentId) {
  return db
    .prepare('SELECT * FROM prescriptions WHERE appointment_id = ? ORDER BY id')
    .all(appointmentId)
    .map((p) => ({
      id: p.id,
      drug: p.drug,
      strength: p.strength,
      perDay: p.per_day,
      times: JSON.parse(p.times_json || '[]'),
      durationDays: p.duration_days,
      withFood: p.with_food,
      instructions: p.instructions,
    }));
}

function visitNote(appointmentId) {
  const row = db.prepare('SELECT * FROM visit_notes WHERE appointment_id = ?').get(appointmentId);
  if (!row) return null;
  return {
    diagnosis: row.diagnosis,
    clinicalNotes: row.clinical_notes,
    followupDays: row.followup_days,
    createdAt: row.created_at,
  };
}

/** Today's dose board for a patient. */
function doseBoard(patientId, { days = 3 } = {}) {
  const from = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
  const to = new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
  return db
    .prepare(
      `SELECT r.id, r.due_at, r.local_label, r.status, p.drug, p.strength, p.with_food, p.instructions
       FROM med_reminders r JOIN prescriptions p ON p.id = r.prescription_id
       WHERE r.patient_id = ? AND r.due_at BETWEEN ? AND ? AND r.status != 'cancelled'
       ORDER BY r.due_at LIMIT 200`
    )
    .all(patientId, from, to);
}

function markDose({ patientId, doseId, action }) {
  const row = db.prepare('SELECT * FROM med_reminders WHERE id = ?').get(doseId);
  if (!row || row.patient_id !== patientId) throw notFound('That dose is not on your list.');
  if (row.status === 'cancelled') throw conflict('That course was stopped.');
  const status = action === 'taken' ? 'taken' : 'skipped';
  db.prepare('UPDATE med_reminders SET status = ?, acted_at = ? WHERE id = ?').run(status, t.nowIso(), doseId);
  if (status === 'taken') outbox.cancelPending(`email:med:${row.prescription_id}:${row.id}`);
  return { id: doseId, status };
}

/** Adherence, shown to the doctor at the next visit rather than buried. */
function adherence(patientId) {
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'taken' THEN 1 ELSE 0 END) AS taken,
         SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
         SUM(CASE WHEN status = 'notified' AND due_at < ? THEN 1 ELSE 0 END) AS missed
       FROM med_reminders WHERE patient_id = ? AND due_at < ? AND status != 'cancelled'`
    )
    .get(t.nowIso(), patientId, t.nowIso());
  const taken = row.taken || 0;
  const total = taken + (row.skipped || 0) + (row.missed || 0);
  return { taken, skipped: row.skipped || 0, missed: row.missed || 0, rate: total ? Math.round((taken / total) * 100) : null };
}

module.exports = {
  completeVisit, prescriptionsFor, visitNote, doseBoard, markDose,
  adherence, enqueueVisitSummaryEmail, normaliseTimes, buildReminderRows, DEFAULT_TIMES,
};

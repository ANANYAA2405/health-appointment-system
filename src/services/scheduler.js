'use strict';
/**
 * Background jobs. Deliberately plain setInterval timers rather than a cron
 * dependency — the intervals are seconds, not calendar expressions.
 *
 * Every loop is re-entrancy guarded and wrapped so one bad row cannot kill the
 * timer and silently stop all delivery, which is the classic way a "reliable"
 * notification system dies quietly in production.
 */
const { db } = require('../db');
const config = require('../config');
const t = require('../lib/time');
const outbox = require('./outbox');
const mailer = require('./mailer');
const calendar = require('./calendar');
const booking = require('./booking');
const llm = require('./llm');
const visits = require('./visits');

const log = (...args) => console.log(new Date().toISOString(), '[jobs]', ...args);
const running = new Set();
const timers = [];

async function guarded(name, fn) {
  if (running.has(name)) return;
  running.add(name);
  try {
    await fn();
  } catch (err) {
    log(`${name} failed:`, err.message);
  } finally {
    running.delete(name);
  }
}

/* ------------------------------ outbox drain ------------------------------ */

async function handleEmail(job) {
  const payload = JSON.parse(job.payload_json);
  await mailer.send(payload);
}

async function handleCalendar(job) {
  const payload = JSON.parse(job.payload_json);
  const appt = booking.byId(payload.appointmentId);
  if (!appt) return { skipped: 'appointment gone' };

  if (!calendar.isConnected(payload.userId)) {
    // Not an error. The user simply has not linked Google; the .ics download
    // and the in-app thread still cover them.
    db.prepare("UPDATE outbox SET status = 'skipped', last_error = ?, updated_at = ? WHERE id = ?")
      .run('Google Calendar not connected for this user', t.nowIso(), job.id);
    return { skipped: true };
  }

  if (job.event_type === 'calendar_delete') {
    await calendar.deleteEvent(payload.userId, payload.appointmentId);
  } else {
    if (appt.status === 'cancelled') return { skipped: 'appointment cancelled' };
    await calendar.upsertEvent(payload.userId, appt, payload.role);
  }
  return { ok: true };
}

async function drainOutbox() {
  const jobs = outbox.claimBatch(config.jobs.outboxBatch);
  for (const job of jobs) {
    try {
      const result = job.channel === 'email' ? await handleEmail(job) : await handleCalendar(job);
      if (result && result.skipped) continue; // status already set
      outbox.markSent(job.id);
    } catch (err) {
      const permanent = err && (err.permanent === true);
      const dead = outbox.markFailed(job.id, job.attempts, err.message, { permanent });
      if (dead) log(`outbox ${job.id} (${job.event_type}) dead-lettered: ${err.message}`);
    }
  }
}

/* ------------------------------ hold reaper ------------------------------- */

function reapHolds() {
  const freed = booking.reapExpiredHolds();
  if (freed) log(`released ${freed} expired hold(s)`);
  db.prepare('DELETE FROM revoked_tokens WHERE expires_at < ?').run(t.nowIso());
  db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?')
    .run(new Date(Date.now() - 48 * 3600 * 1000).toISOString());
  // Appointments nobody ever closed out. Marking them keeps the doctor's
  // triage board honest instead of showing yesterday's list forever.
  db.prepare(
    `UPDATE appointments SET status = 'no_show', updated_at = ?
     WHERE status = 'booked' AND ends_at < ?`
  ).run(t.nowIso(), new Date(Date.now() - 6 * 3600 * 1000).toISOString());
}

/* --------------------------- medication reminders -------------------------- */

function fireMedicationReminders() {
  const now = t.nowIso();
  const due = db
    .prepare(
      `SELECT r.*, p.drug, p.strength, p.with_food, p.instructions, u.email AS patient_email
       FROM med_reminders r
       JOIN prescriptions p ON p.id = r.prescription_id
       JOIN users u ON u.id = r.patient_id
       WHERE r.status = 'pending' AND r.due_at <= ?
       ORDER BY r.due_at LIMIT 100`
    )
    .all(now);
  if (!due.length) return;

  const tx = db.transaction((rows) => {
    for (const r of rows) {
      // Older than 6 hours: the moment has passed, do not email someone at 3am
      // about a dose they should have taken before dinner. Mark it and move on.
      if (Date.now() - new Date(r.due_at).getTime() > 6 * 3600 * 1000) {
        db.prepare("UPDATE med_reminders SET status = 'skipped', acted_at = ? WHERE id = ?").run(now, r.id);
        continue;
      }
      outbox.enqueue('email', 'medication_reminder', `email:med:${r.prescription_id}:${r.id}`, {
        to: r.patient_email,
        template: 'medication_reminder',
        data: {
          drug: r.drug,
          strength: r.strength,
          localLabel: r.local_label,
          withFood: r.with_food,
          instructions: r.instructions,
          link: `${config.publicUrl}/app#/medicines`,
        },
      });
      db.prepare("UPDATE med_reminders SET status = 'notified', notified_at = ? WHERE id = ?").run(now, r.id);
    }
  });
  tx.immediate(due);
  log(`queued ${due.length} medication reminder(s)`);
}

/* ---------------------------- AI summary sweeper --------------------------- */

/**
 * Summaries are generated inline after booking, but a crash mid-generation
 * would leave a row stuck on 'pending'. This picks those up, plus any booking
 * whose summary never got created at all.
 */
async function sweepSummaries() {
  const stalePending = db
    .prepare(
      `SELECT s.appointment_id FROM ai_summaries s
       WHERE s.kind = 'pre_visit' AND s.status = 'pending' AND s.updated_at < ?
       LIMIT 5`
    )
    .all(new Date(Date.now() - 120000).toISOString());

  const missing = db
    .prepare(
      `SELECT a.id AS appointment_id FROM appointments a
       JOIN symptom_forms f ON f.appointment_id = a.id
       LEFT JOIN ai_summaries s ON s.appointment_id = a.id AND s.kind = 'pre_visit'
       WHERE a.status = 'booked' AND s.id IS NULL LIMIT 5`
    )
    .all();

  for (const row of [...stalePending, ...missing]) {
    await llm.generatePreVisit(row.appointment_id);
  }

  const postPending = db
    .prepare(
      `SELECT s.appointment_id FROM ai_summaries s
       WHERE s.kind = 'post_visit' AND s.status = 'pending' AND s.updated_at < ? LIMIT 5`
    )
    .all(new Date(Date.now() - 120000).toISOString());
  for (const row of postPending) {
    const result = await llm.generatePostVisit(row.appointment_id);
    if (result) visits.enqueueVisitSummaryEmail(row.appointment_id, result);
  }
}

/* --------------------------------- wiring --------------------------------- */

function start() {
  if (!config.jobs.enabled) {
    log('background jobs disabled (JOBS_ENABLED=false)');
    return () => {};
  }
  const add = (name, ms, fn) => {
    const timer = setInterval(() => guarded(name, fn), ms);
    if (timer.unref) timer.unref();
    timers.push(timer);
  };
  add('outbox', config.jobs.outboxIntervalMs, drainOutbox);
  add('reaper', config.jobs.reaperIntervalMs, reapHolds);
  add('reminders', config.jobs.reminderIntervalMs, fireMedicationReminders);
  add('summaries', 90000, sweepSummaries);
  log(`started (outbox ${config.jobs.outboxIntervalMs}ms, reaper ${config.jobs.reaperIntervalMs}ms, reminders ${config.jobs.reminderIntervalMs}ms)`);

  // First pass immediately so a fresh boot flushes anything left from a crash.
  setTimeout(() => guarded('reaper', reapHolds), 1000);
  setTimeout(() => guarded('outbox', drainOutbox), 1500);

  return () => timers.forEach(clearInterval);
}

module.exports = { start, drainOutbox, reapHolds, fireMedicationReminders, sweepSummaries };

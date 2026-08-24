'use strict';
/**
 * Transactional outbox.
 *
 * The failure this prevents: a booking commits, then SendGrid times out, the
 * request throws, and the patient sees an error for an appointment that exists.
 * Or worse — the code rolls the booking back after the email already went out.
 * Enqueueing inside the same transaction as the state change makes "booked" and
 * "will be notified" atomic; delivery happens afterwards and can retry freely.
 */
const { db } = require('../db');
const config = require('../config');
const { nowIso } = require('../lib/time');

const BASE_BACKOFF_MS = 20000;

/** Must be called inside the caller's transaction. dedupeKey makes it idempotent. */
function enqueue(channel, eventType, dedupeKey, payload, { delayMs = 0 } = {}) {
  const now = nowIso();
  db.prepare(
    `INSERT OR IGNORE INTO outbox
       (channel, event_type, dedupe_key, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`
  ).run(
    channel,
    eventType,
    dedupeKey,
    JSON.stringify(payload),
    new Date(Date.now() + delayMs).toISOString(),
    now,
    now
  );
}

/** Cancels queued-but-unsent work — e.g. a reminder for a cancelled appointment. */
function cancelPending(prefix) {
  return db
    .prepare(
      `UPDATE outbox SET status = 'skipped', updated_at = ?
       WHERE status = 'pending' AND dedupe_key LIKE ?`
    )
    .run(nowIso(), `${prefix}%`).changes;
}

function claimBatch(limit) {
  const now = nowIso();
  // Claim by stamping locked_at inside a transaction so two workers (or a
  // double-fired timer) cannot pick up the same row.
  const claim = db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT * FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= ?
           AND (locked_at IS NULL OR locked_at < ?)
         ORDER BY next_attempt_at LIMIT ?`
      )
      .all(now, new Date(Date.now() - 120000).toISOString(), limit);
    const stmt = db.prepare('UPDATE outbox SET locked_at = ? WHERE id = ?');
    for (const r of rows) stmt.run(now, r.id);
    return rows;
  });
  return claim.immediate();
}

function markSent(id) {
  db.prepare(
    `UPDATE outbox SET status = 'sent', locked_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?`
  ).run(nowIso(), id);
}

function markFailed(id, attempts, error, { permanent = false } = {}) {
  const next = attempts + 1;
  const dead = permanent || next >= config.jobs.outboxMaxAttempts;
  // Exponential backoff with jitter: 20s, 40s, 80s… Jitter stops a provider
  // outage from producing a synchronised retry stampede when it recovers.
  const jitter = Math.floor(Math.random() * 5000);
  const delay = BASE_BACKOFF_MS * 2 ** attempts + jitter;
  db.prepare(
    `UPDATE outbox SET status = ?, attempts = ?, last_error = ?, locked_at = NULL,
       next_attempt_at = ?, updated_at = ? WHERE id = ?`
  ).run(
    dead ? 'dead' : 'pending',
    next,
    String(error).slice(0, 500),
    new Date(Date.now() + delay).toISOString(),
    nowIso(),
    id
  );
  return dead;
}

function retryDead(id) {
  return db
    .prepare(
      `UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_at = ?, locked_at = NULL, updated_at = ?
       WHERE id = ? AND status IN ('dead','failed')`
    )
    .run(nowIso(), nowIso(), id).changes;
}

function stats() {
  const rows = db.prepare('SELECT channel, status, COUNT(*) AS n FROM outbox GROUP BY channel, status').all();
  const out = { email: {}, calendar: {} };
  for (const r of rows) out[r.channel][r.status] = r.n;
  return out;
}

function recent(limit = 60) {
  return db
    .prepare(
      `SELECT id, channel, event_type, dedupe_key, status, attempts, next_attempt_at, last_error, created_at
       FROM outbox ORDER BY id DESC LIMIT ?`
    )
    .all(limit);
}

module.exports = { enqueue, cancelPending, claimBatch, markSent, markFailed, retryDead, stats, recent };

'use strict';
const crypto = require('crypto');
const { db } = require('../db');
const { tooMany, conflict } = require('./errors');
const { nowIso } = require('./time');

/** Wraps async route handlers so a rejected promise reaches the error middleware. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function clientIp(req) {
  return (req.ip || req.socket.remoteAddress || 'unknown').toString().slice(0, 60);
}

/**
 * Fixed-window counter kept in SQLite. In-memory counters silently reset on
 * every deploy and don't work across instances; this at least survives restarts.
 */
function hit(bucket, limit, windowSeconds) {
  const since = new Date(Date.now() - windowSeconds * 1000).toISOString();
  db.prepare('DELETE FROM rate_events WHERE created_at < ?').run(
    new Date(Date.now() - 24 * 3600 * 1000).toISOString()
  );
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM rate_events WHERE bucket = ? AND created_at >= ?')
    .get(bucket, since);
  if (row.n >= limit) return false;
  db.prepare('INSERT INTO rate_events (bucket, created_at) VALUES (?, ?)').run(bucket, nowIso());
  return true;
}

function rateLimit({ name, limit, windowSeconds, keyFn }) {
  return (req, _res, next) => {
    const key = keyFn ? keyFn(req) : clientIp(req);
    if (!hit(`${name}:${key}`, limit, windowSeconds)) {
      return next(tooMany());
    }
    next();
  };
}

const hashBody = (body) =>
  crypto.createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex');

/**
 * Idempotency-Key support. A replayed POST with the same key and body replays
 * the stored response; the same key with a *different* body is a client bug and
 * is rejected loudly rather than quietly creating a second appointment.
 */
function idempotency(endpoint) {
  return (req, res, next) => {
    const key = req.headers['idempotency-key'];
    if (!key || typeof key !== 'string' || key.length > 120) return next();
    const scoped = `${req.user ? req.user.id : 'anon'}:${endpoint}:${key}`;
    const requestHash = hashBody(req.body);
    const existing = db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get(scoped);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return next(conflict('This Idempotency-Key was already used with a different request body.'));
      }
      if (existing.status_code) {
        return res.status(existing.status_code).json(JSON.parse(existing.response_json));
      }
      return next(conflict('An identical request is already in flight.'));
    }
    try {
      db.prepare(
        `INSERT INTO idempotency_keys (key, user_id, endpoint, request_hash, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(scoped, req.user ? req.user.id : 0, endpoint, requestHash, nowIso());
    } catch {
      return next(conflict('An identical request is already in flight.'));
    }
    const originalJson = res.json.bind(res);
    res.json = (payload) => {
      try {
        db.prepare('UPDATE idempotency_keys SET status_code = ?, response_json = ? WHERE key = ?')
          .run(res.statusCode, JSON.stringify(payload), scoped);
      } catch { /* recording the replay is best-effort */ }
      return originalJson(payload);
    };
    next();
  };
}

function audit(req, action, entity, entityId, meta) {
  try {
    db.prepare(
      `INSERT INTO audit_log (actor_id, actor_role, action, entity, entity_id, meta_json, ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      req && req.user ? req.user.id : null,
      req && req.user ? req.user.role : null,
      action,
      entity || null,
      entityId == null ? null : String(entityId),
      meta ? JSON.stringify(meta) : null,
      req ? clientIp(req) : null,
      nowIso()
    );
  } catch { /* audit must never break the request */ }
}

module.exports = { wrap, rateLimit, idempotency, audit, clientIp, hit };

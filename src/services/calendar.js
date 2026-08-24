'use strict';
/**
 * Google Calendar over the raw REST API using Node's built-in fetch.
 *
 * The googleapis package is ~50 MB for three endpoints (insert, patch, delete)
 * plus a token refresh, and the brief asks for minimal dependencies. This module
 * implements exactly those four calls, plus an .ics fallback so calendar
 * delivery still works for users who never connect Google.
 */
const crypto = require('crypto');
const { db } = require('../db');
const config = require('../config');
const t = require('../lib/time');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const API = 'https://www.googleapis.com/calendar/v3';
const SCOPE = 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/userinfo.email';

class CalendarError extends Error {
  constructor(message, { permanent = false, status = 0 } = {}) {
    super(message);
    this.permanent = permanent;
    this.status = status;
  }
}

function isConnected(userId) {
  const row = db
    .prepare("SELECT revoked, refresh_token FROM oauth_tokens WHERE user_id = ? AND provider = 'google'")
    .get(userId);
  return Boolean(row && !row.revoked && row.refresh_token);
}

function connectionInfo(userId) {
  const row = db
    .prepare("SELECT account_email, revoked, updated_at FROM oauth_tokens WHERE user_id = ? AND provider = 'google'")
    .get(userId);
  if (!row) return { connected: false, configured: config.google.enabled };
  return {
    connected: !row.revoked,
    configured: config.google.enabled,
    accountEmail: row.account_email,
    updatedAt: row.updated_at,
  };
}

function buildAuthUrl(userId) {
  if (!config.google.enabled) throw new CalendarError('Google Calendar is not configured on this server.', { permanent: true });
  const state = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO oauth_states (state, user_id, created_at) VALUES (?, ?, ?)').run(state, userId, t.nowIso());
  db.prepare("DELETE FROM oauth_states WHERE created_at < ?").run(new Date(Date.now() - 900000).toISOString());
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: config.google.redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',       // we need a refresh token for background jobs
    prompt: 'consent',            // forces a refresh token even on re-consent
    include_granted_scopes: 'true',
    state,                        // CSRF guard on the OAuth callback
  });
  return `${AUTH_URL}?${params}`;
}

function consumeState(state) {
  const row = db.prepare('SELECT * FROM oauth_states WHERE state = ?').get(state);
  if (!row) return null;
  db.prepare('DELETE FROM oauth_states WHERE state = ?').run(state);
  if (Date.now() - new Date(row.created_at).getTime() > 900000) return null;
  return row.user_id;
}

async function postForm(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(12000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const permanent = json.error === 'invalid_grant' || res.status === 400 || res.status === 401;
    throw new CalendarError(`Google token error: ${json.error || res.status}`, { permanent, status: res.status });
  }
  return json;
}

async function exchangeCode(code, userId) {
  const tok = await postForm(TOKEN_URL, {
    code,
    client_id: config.google.clientId,
    client_secret: config.google.clientSecret,
    redirect_uri: config.google.redirectUri,
    grant_type: 'authorization_code',
  });
  let accountEmail = null;
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) accountEmail = (await res.json()).email || null;
  } catch { /* the email is a nicety, not a requirement */ }

  const now = t.nowIso();
  const existing = db
    .prepare("SELECT refresh_token FROM oauth_tokens WHERE user_id = ? AND provider = 'google'")
    .get(userId);
  db.prepare(
    `INSERT INTO oauth_tokens (user_id, provider, access_token, refresh_token, expires_at, scope, account_email, revoked, created_at, updated_at)
     VALUES (?, 'google', ?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(user_id, provider) DO UPDATE SET
       access_token = excluded.access_token,
       refresh_token = COALESCE(excluded.refresh_token, oauth_tokens.refresh_token),
       expires_at = excluded.expires_at, scope = excluded.scope,
       account_email = excluded.account_email, revoked = 0, updated_at = excluded.updated_at`
  ).run(
    userId,
    tok.access_token,
    // Google only returns refresh_token on first consent — never overwrite a
    // stored one with null, or every re-auth silently breaks background sync.
    tok.refresh_token || (existing && existing.refresh_token) || null,
    new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString(),
    tok.scope || SCOPE,
    accountEmail,
    now,
    now
  );
  return { accountEmail };
}

function disconnect(userId) {
  db.prepare("UPDATE oauth_tokens SET revoked = 1, access_token = NULL, updated_at = ? WHERE user_id = ? AND provider = 'google'")
    .run(t.nowIso(), userId);
  db.prepare("UPDATE calendar_links SET status = 'deleted', updated_at = ? WHERE user_id = ?").run(t.nowIso(), userId);
}

async function accessTokenFor(userId) {
  const row = db.prepare("SELECT * FROM oauth_tokens WHERE user_id = ? AND provider = 'google'").get(userId);
  if (!row || row.revoked) throw new CalendarError('User has not connected Google Calendar.', { permanent: true });
  // 60-second skew guard so a token doesn't expire mid-flight.
  if (row.access_token && row.expires_at && new Date(row.expires_at).getTime() - 60000 > Date.now()) {
    return row.access_token;
  }
  if (!row.refresh_token) throw new CalendarError('No refresh token stored; reconnect required.', { permanent: true });
  try {
    const tok = await postForm(TOKEN_URL, {
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      refresh_token: row.refresh_token,
      grant_type: 'refresh_token',
    });
    db.prepare(
      "UPDATE oauth_tokens SET access_token = ?, expires_at = ?, updated_at = ? WHERE user_id = ? AND provider = 'google'"
    ).run(tok.access_token, new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString(), t.nowIso(), userId);
    return tok.access_token;
  } catch (err) {
    // The user revoked access from their Google account page. Mark it so the
    // outbox stops retrying forever and the UI can prompt a reconnect.
    if (err.permanent) {
      db.prepare("UPDATE oauth_tokens SET revoked = 1, updated_at = ? WHERE user_id = ? AND provider = 'google'")
        .run(t.nowIso(), userId);
    }
    throw err;
  }
}

async function callApi(userId, method, path, body) {
  const token = await accessTokenFor(userId);
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 204 || res.status === 404) return { status: res.status };
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const retryable = res.status === 429 || res.status >= 500;
    throw new CalendarError(
      `Google Calendar ${method} ${path} failed (${res.status}): ${(json.error && json.error.message) || 'unknown'}`,
      { permanent: !retryable, status: res.status }
    );
  }
  return json;
}

function eventBody(appt, viewerRole) {
  const other = viewerRole === 'patient' ? `Dr ${appt.doctorName}` : appt.patientName;
  return {
    summary: viewerRole === 'patient'
      ? `Appointment — Dr ${appt.doctorName}`
      : `Consultation — ${appt.patientName}`,
    description: [
      `${config.clinic.name}`,
      `With: ${other}`,
      appt.specialisation ? `Specialisation: ${appt.specialisation}` : '',
      appt.room ? `Room: ${appt.room}` : '',
      `Reference: ${appt.publicId}`,
      `Manage: ${config.publicUrl}/app#/appointment/${appt.publicId}`,
    ].filter(Boolean).join('\n'),
    location: appt.room || config.clinic.name,
    start: { dateTime: appt.startsAt, timeZone: config.clinic.timezone },
    end: { dateTime: appt.endsAt, timeZone: config.clinic.timezone },
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 60 }, { method: 'email', minutes: 1440 }] },
    // Deterministic id makes create idempotent: a retry after a timeout that
    // actually succeeded returns 409 rather than making a duplicate event.
    id: googleEventId(appt.publicId, appt.userId),
  };
}

function googleEventId(publicId, userId) {
  return `ct${crypto.createHash('sha1').update(`${publicId}:${userId}`).digest('hex').slice(0, 24)}`;
}

async function upsertEvent(userId, appt, viewerRole) {
  const calendarId = encodeURIComponent(config.google.calendarId);
  const body = eventBody({ ...appt, userId }, viewerRole);
  const eventId = body.id;
  const existing = db
    .prepare("SELECT * FROM calendar_links WHERE appointment_id = ? AND user_id = ? AND provider = 'google'")
    .get(appt.id, userId);

  try {
    if (existing && existing.status === 'active') {
      await callApi(userId, 'PATCH', `/calendars/${calendarId}/events/${existing.event_id}`, body);
    } else {
      await callApi(userId, 'POST', `/calendars/${calendarId}/events`, body);
    }
  } catch (err) {
    // 409 means the deterministic id already exists — that is success for us.
    if (err.status === 409) {
      await callApi(userId, 'PATCH', `/calendars/${calendarId}/events/${eventId}`, { ...body, id: undefined });
    } else {
      throw err;
    }
  }

  const now = t.nowIso();
  db.prepare(
    `INSERT INTO calendar_links (appointment_id, user_id, provider, calendar_id, event_id, status, created_at, updated_at)
     VALUES (?, ?, 'google', ?, ?, 'active', ?, ?)
     ON CONFLICT(appointment_id, user_id, provider) DO UPDATE SET
       event_id = excluded.event_id, status = 'active', updated_at = excluded.updated_at`
  ).run(appt.id, userId, config.google.calendarId, eventId, now, now);
  return eventId;
}

async function deleteEvent(userId, appointmentId) {
  const link = db
    .prepare("SELECT * FROM calendar_links WHERE appointment_id = ? AND user_id = ? AND provider = 'google'")
    .get(appointmentId, userId);
  if (!link || link.status === 'deleted') return { skipped: true };
  const calendarId = encodeURIComponent(link.calendar_id);
  // A 404/410 means someone already deleted it by hand — treat as done.
  try {
    await callApi(userId, 'DELETE', `/calendars/${calendarId}/events/${link.event_id}`);
  } catch (err) {
    if (err.status !== 404 && err.status !== 410) throw err;
  }
  db.prepare("UPDATE calendar_links SET status = 'deleted', updated_at = ? WHERE id = ?").run(t.nowIso(), link.id);
  return { deleted: true };
}

/** Fallback for users without Google: a downloadable event file. */
function buildIcs(appt, viewerRole) {
  const stamp = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const fold = (line) => line.match(/.{1,73}/g).join('\r\n ');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Care Thread//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${appt.publicId}@care-thread`,
    `DTSTAMP:${stamp(new Date().toISOString())}`,
    `DTSTART:${stamp(appt.startsAt)}`,
    `DTEND:${stamp(appt.endsAt)}`,
    fold(`SUMMARY:${viewerRole === 'patient' ? `Appointment — Dr ${appt.doctorName}` : `Consultation — ${appt.patientName}`}`),
    fold(`DESCRIPTION:${config.clinic.name}\\nReference ${appt.publicId}`),
    fold(`LOCATION:${appt.room || config.clinic.name}`),
    'BEGIN:VALARM', 'TRIGGER:-PT60M', 'ACTION:DISPLAY', 'DESCRIPTION:Appointment reminder', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return lines.join('\r\n');
}

module.exports = {
  CalendarError, isConnected, connectionInfo, buildAuthUrl, consumeState,
  exchangeCode, disconnect, upsertEvent, deleteEvent, buildIcs, googleEventId,
};

'use strict';
const { badRequest } = require('./errors');

/**
 * Hand-rolled validation instead of a schema library, per the "minimal
 * dependencies" instruction. Everything is allow-list: unknown fields are never
 * copied onto a record, which closes mass-assignment (e.g. a patient POSTing
 * `role: "admin"` to /auth/register).
 */

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;

function str(value, field, { min = 0, max = 500, required = true, trim = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`${field} is required.`);
    return null;
  }
  if (typeof value !== 'string') throw badRequest(`${field} must be text.`);
  const out = trim ? value.trim() : value;
  if (out.length < min) throw badRequest(`${field} must be at least ${min} characters.`);
  if (out.length > max) throw badRequest(`${field} must be under ${max} characters.`);
  return out;
}

function int(value, field, { min = -Infinity, max = Infinity, required = true, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`${field} is required.`);
    return fallback;
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n)) throw badRequest(`${field} must be a whole number.`);
  if (n < min || n > max) throw badRequest(`${field} must be between ${min} and ${max}.`);
  return n;
}

function num(value, field, { min = -Infinity, max = Infinity, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`${field} is required.`);
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw badRequest(`${field} must be a number.`);
  if (n < min || n > max) throw badRequest(`${field} must be between ${min} and ${max}.`);
  return n;
}

function email(value, field = 'Email') {
  const raw = str(value, field, { max: 254 });
  if (!EMAIL_RE.test(raw)) throw badRequest('Enter a valid email address.');
  return { raw, norm: raw.toLowerCase() };
}

function oneOf(value, field, allowed, { required = true, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`${field} is required.`);
    return fallback;
  }
  if (!allowed.includes(value)) {
    throw badRequest(`${field} must be one of: ${allowed.join(', ')}.`);
  }
  return value;
}

function list(value, field, { max = 25, itemMax = 80 } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest(`${field} must be a list.`);
  if (value.length > max) throw badRequest(`${field} can hold at most ${max} entries.`);
  return value.map((v, i) => str(v, `${field}[${i}]`, { max: itemMax }));
}

function iso(value, field) {
  const raw = str(value, field, { max: 40 });
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw badRequest(`${field} must be a valid date-time.`);
  return d;
}

/**
 * Passwords: length is the dominant factor, so require 10+ rather than a
 * complexity theatre rule, and reject the handful of strings that show up in
 * every credential-stuffing list.
 */
const COMMON = new Set([
  'password12', 'password123', '1234567890', 'qwertyuiop', 'letmein123',
  'iloveyou12', 'admin12345', 'welcome123', 'password1234',
]);
function password(value, field = 'Password') {
  const raw = str(value, field, { min: 10, max: 200, trim: false });
  if (COMMON.has(raw.toLowerCase())) throw badRequest('That password is too common. Choose another.');
  if (/^(.)\1+$/.test(raw)) throw badRequest('That password is too simple. Choose another.');
  return raw;
}

/** Strip control characters that would corrupt an email header or a log line. */
function safeLine(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
}

module.exports = { str, int, num, email, oneOf, list, iso, password, safeLine, EMAIL_RE };

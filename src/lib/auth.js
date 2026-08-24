'use strict';
/**
 * Auth primitives built on node:crypto — no bcrypt / jsonwebtoken dependency.
 * scrypt is memory-hard and ships with Node; HS256 is 30 lines of HMAC.
 */
const crypto = require('crypto');
const config = require('../config');
const { db } = require('../db');
const { unauthorized, forbidden } = require('./errors');

const N = config.auth.scryptN;
const KEYLEN = 64;

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(plain, salt, KEYLEN, { N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  return `scrypt$${N}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

function verifyPassword(plain, stored) {
  try {
    const [scheme, n, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(hashB64, 'base64');
    const derived = crypto.scryptSync(plain, salt, expected.length, {
      N: Number(n), r: 8, p: 1, maxmem: 256 * 1024 * 1024,
    });
    // Constant-time: a fast "wrong password" reply is a timing oracle.
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64url = (s) => Buffer.from(s, 'base64url').toString('utf8');

function signToken(payload, ttlSeconds = config.auth.accessTtlSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + ttlSeconds, jti: crypto.randomUUID() };
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const data = `${head}.${b64url(JSON.stringify(body))}`;
  const sig = crypto.createHmac('sha256', config.auth.jwtSecret).update(data).digest('base64url');
  return { token: `${data}.${sig}`, jti: body.jti, expiresAt: new Date(body.exp * 1000).toISOString() };
}

function verifyToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts;
  const expected = crypto
    .createHmac('sha256', config.auth.jwtSecret)
    .update(`${head}.${body}`)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let claims;
  try {
    const header = JSON.parse(fromB64url(head));
    // Reject alg:none and algorithm-confusion attempts outright.
    if (header.alg !== 'HS256') return null;
    claims = JSON.parse(fromB64url(body));
  } catch {
    return null;
  }
  if (!claims.exp || claims.exp * 1000 < Date.now()) return null;
  const revoked = db.prepare('SELECT 1 FROM revoked_tokens WHERE jti = ?').get(claims.jti);
  if (revoked) return null;
  return claims;
}

function revokeToken(jti, expiresAt) {
  db.prepare('INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)').run(jti, expiresAt);
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const chunk of header.split(';')) {
    const i = chunk.indexOf('=');
    if (i === -1) continue;
    out[chunk.slice(0, i).trim()] = decodeURIComponent(chunk.slice(i + 1).trim());
  }
  return out;
}

function setSessionCookie(res, token, ttlSeconds = config.auth.accessTtlSeconds) {
  const bits = [
    `${config.auth.cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',                 // JS cannot read it, so XSS cannot exfiltrate the session
    'SameSite=Lax',             // blocks cross-site POST CSRF while keeping OAuth returns working
    `Max-Age=${ttlSeconds}`,
  ];
  if (config.isProd) bits.push('Secure');
  res.append('Set-Cookie', bits.join('; '));
}

function clearSessionCookie(res) {
  res.append('Set-Cookie', `${config.auth.cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

/** Attaches req.user when a valid session exists. Never throws. */
function attachUser(req, _res, next) {
  const cookies = parseCookies(req.headers.cookie);
  let token = cookies[config.auth.cookieName];
  const header = req.headers.authorization;
  if (!token && header && header.startsWith('Bearer ')) token = header.slice(7);
  const claims = token ? verifyToken(token) : null;
  if (claims) {
    const user = db
      .prepare('SELECT id, role, full_name, email, is_active FROM users WHERE id = ?')
      .get(claims.sub);
    // Role is re-read from the database every request: a demoted account loses
    // access immediately instead of when its token happens to expire.
    if (user && user.is_active) {
      req.user = { ...user, jti: claims.jti, tokenExp: claims.exp };
    }
  }
  next();
}

function requireAuth(req, _res, next) {
  if (!req.user) return next(unauthorized());
  next();
}

function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user) return next(unauthorized());
    if (!roles.includes(req.user.role)) return next(forbidden());
    next();
  };
}

module.exports = {
  hashPassword, verifyPassword, signToken, verifyToken, revokeToken,
  setSessionCookie, clearSessionCookie, parseCookies,
  attachUser, requireAuth, requireRole,
};

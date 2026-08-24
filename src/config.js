'use strict';
/**
 * Configuration. Loads .env with a tiny native parser (no dotenv dependency)
 * and validates anything that would silently break the app at runtime.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvFile(path.join(ROOT, '.env'));

const env = process.env;
const bool = (v, d = false) => (v === undefined ? d : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};

const NODE_ENV = env.NODE_ENV || 'development';
const isProd = NODE_ENV === 'production';

// A missing JWT secret in production is a real vulnerability, not a warning.
let jwtSecret = env.JWT_SECRET;
if (!jwtSecret) {
  if (isProd) {
    throw new Error('JWT_SECRET must be set in production. Generate one: openssl rand -hex 32');
  }
  jwtSecret = crypto.randomBytes(32).toString('hex');
  console.warn('[config] JWT_SECRET missing — generated an ephemeral dev secret. Sessions reset on restart.');
}

const config = {
  env: NODE_ENV,
  isProd,
  root: ROOT,
  port: int(env.PORT, 3000),
  publicUrl: (env.PUBLIC_URL || `http://localhost:${int(env.PORT, 3000)}`).replace(/\/+$/, ''),
  trustProxy: bool(env.TRUST_PROXY, isProd),

  clinic: {
    name: env.CLINIC_NAME || 'Meridian Family Clinic',
    timezone: env.CLINIC_TIMEZONE || 'Asia/Kolkata',
    supportEmail: env.CLINIC_SUPPORT_EMAIL || 'care@meridian.example',
    // Booking window guards
    minLeadMinutes: int(env.MIN_LEAD_MINUTES, 30),
    maxAdvanceDays: int(env.MAX_ADVANCE_DAYS, 60),
    holdSeconds: int(env.SLOT_HOLD_SECONDS, 300),
    maxOpenHoldsPerPatient: int(env.MAX_OPEN_HOLDS_PER_PATIENT, 3),
    maxActiveApptsPerPatient: int(env.MAX_ACTIVE_APPTS_PER_PATIENT, 8),
    reminderLeadMinutes: int(env.REMINDER_LEAD_MINUTES, 1440),
  },

  auth: {
    jwtSecret,
    accessTtlSeconds: int(env.ACCESS_TOKEN_TTL, 60 * 60 * 12),
    cookieName: env.COOKIE_NAME || 'ct_session',
    maxFailedLogins: int(env.MAX_FAILED_LOGINS, 8),
    lockoutMinutes: int(env.LOCKOUT_MINUTES, 15),
    scryptN: int(env.SCRYPT_N, 16384),
  },

  db: {
    file: env.DATABASE_FILE || path.join(ROOT, 'data', 'clinic.sqlite'),
  },

  llm: {
    provider: (env.LLM_PROVIDER || 'mock').toLowerCase(), // anthropic | openai | mock
    apiKey: env.LLM_API_KEY || env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || '',
    model: env.LLM_MODEL || 'claude-sonnet-4-6',
    baseUrl: env.LLM_BASE_URL || '',
    timeoutMs: int(env.LLM_TIMEOUT_MS, 15000),
    maxAttempts: int(env.LLM_MAX_ATTEMPTS, 3),
    maxSymptomChars: int(env.LLM_MAX_SYMPTOM_CHARS, 4000),
    perUserPerHour: int(env.LLM_RATE_PER_USER_HOUR, 40),
  },

  mail: {
    from: env.MAIL_FROM || 'Meridian Clinic <no-reply@meridian.example>',
    transport: (env.MAIL_TRANSPORT || 'file').toLowerCase(), // smtp | file
    host: env.SMTP_HOST || '',
    port: int(env.SMTP_PORT, 587),
    secure: bool(env.SMTP_SECURE, false),
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    outDir: env.MAIL_OUT_DIR || path.join(ROOT, 'data', 'outbox-mail'),
  },

  google: {
    clientId: env.GOOGLE_CLIENT_ID || '',
    clientSecret: env.GOOGLE_CLIENT_SECRET || '',
    redirectUri: env.GOOGLE_REDIRECT_URI || `${(env.PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, '')}/api/calendar/google/callback`,
    calendarId: env.GOOGLE_CALENDAR_ID || 'primary',
  },

  jobs: {
    enabled: bool(env.JOBS_ENABLED, true),
    outboxIntervalMs: int(env.OUTBOX_INTERVAL_MS, 10000),
    reaperIntervalMs: int(env.REAPER_INTERVAL_MS, 20000),
    reminderIntervalMs: int(env.REMINDER_INTERVAL_MS, 60000),
    outboxBatch: int(env.OUTBOX_BATCH, 25),
    outboxMaxAttempts: int(env.OUTBOX_MAX_ATTEMPTS, 6),
  },
};

config.mail.enabled = config.mail.transport === 'smtp' ? Boolean(config.mail.host) : true;
config.google.enabled = Boolean(config.google.clientId && config.google.clientSecret);

module.exports = config;

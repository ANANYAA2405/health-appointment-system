'use strict';
const path = require('path');
const express = require('express');
const config = require('./config');
const { db } = require('./db');
const { AppError, notFound } = require('./lib/errors');
const authLib = require('./lib/auth');
const { wrap, rateLimit } = require('./lib/http');
const scheduler = require('./services/scheduler');

const app = express();
if (config.trustProxy) app.set('trust proxy', 1);
app.disable('x-powered-by');

/**
 * Security headers, written out rather than pulled from helmet — three lines of
 * dependency-free config beats another package for this.
 * The CSP has no 'unsafe-inline' for scripts: the frontend is external files and
 * builds DOM with textContent, so a symptom note containing <script> is inert.
 */
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (config.isProd) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  // Patient data must never sit in a shared cache.
  if (req.path.startsWith('/api')) res.setHeader('Cache-Control', 'no-store');
  next();
});

// 256 kB is generous for a symptom form and stops a trivial memory-exhaustion POST.
app.use(express.json({ limit: '256kb' }));
app.use(authLib.attachUser);

app.use('/api', rateLimit({ name: 'api', limit: 600, windowSeconds: 60 }));

app.get('/api/health', (_req, res) => {
  let dbOk = true;
  try {
    db.prepare('SELECT 1').get();
  } catch {
    dbOk = false;
  }
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    service: 'care-thread',
    time: new Date().toISOString(),
    timezone: config.clinic.timezone,
    jobs: config.jobs.enabled,
  });
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/calendar', require('./routes/calendar'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api', require('./routes/appointments'));
app.use('/api', require('./routes/clinical'));

app.use('/api', (_req, _res, next) => next(notFound('No such endpoint.')));

app.use(express.static(path.join(config.root, 'public'), {
  maxAge: config.isProd ? '1h' : 0,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

// The frontend is a hash-router SPA, so every non-API path serves the shell.
app.get('*', (_req, res) => {
  res.sendFile(path.join(config.root, 'public', 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ error: { code: 'bad_json', message: 'That request body was not valid JSON.' } });
  }
  if (err && err.expected) {
    return res.status(err.status).json({
      error: { code: err.code, message: err.message, details: err.details },
    });
  }
  // Unexpected: log it fully, tell the client nothing. Stack traces and SQL
  // fragments in a 500 body are a reconnaissance gift.
  console.error('[error]', req.method, req.path, err);
  res.status(500).json({
    error: { code: 'server_error', message: 'Something went wrong on our side. Please try again.' },
  });
});

function start() {
  const server = app.listen(config.port, () => {
    console.log(`Care Thread running on ${config.publicUrl}`);
    console.log(`  timezone ${config.clinic.timezone} · llm ${config.llm.provider} · mail ${config.mail.transport} · calendar ${config.google.enabled ? 'google' : 'ics only'}`);
  });
  const stopJobs = scheduler.start();

  const shutdown = (signal) => () => {
    console.log(`\n${signal} received, shutting down.`);
    stopJobs();
    server.close(() => {
      try { db.close(); } catch { /* already closed */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on('SIGINT', shutdown('SIGINT'));
  process.on('SIGTERM', shutdown('SIGTERM'));
  // A rejected promise in a background job should be logged, not fatal.
  process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason));
  return server;
}

if (require.main === module) start();

module.exports = { app, start };

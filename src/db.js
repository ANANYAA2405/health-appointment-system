'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

fs.mkdirSync(path.dirname(config.db.file), { recursive: true });

const db = new Database(config.db.file);

// WAL keeps readers off the writer's back; busy_timeout means a concurrent
// writer waits rather than instantly throwing SQLITE_BUSY.
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');

const schema = fs.readFileSync(path.join(config.root, 'db', 'schema.sql'), 'utf8');
db.exec(schema);

/**
 * BEGIN IMMEDIATE takes the write lock up front. Without it SQLite starts
 * deferred, upgrades on first write, and can fail with SQLITE_BUSY_SNAPSHOT
 * halfway through a booking. Every money/slot-critical path uses this.
 */
function txImmediate(fn) {
  const wrapped = db.transaction(fn);
  return (...args) => wrapped.immediate(...args);
}

const isUniqueViolation = (err) =>
  !!err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT');

module.exports = { db, txImmediate, isUniqueViolation };

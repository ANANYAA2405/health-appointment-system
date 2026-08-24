-- Care Thread — schema
-- All instants are stored as ISO-8601 UTC strings ('2026-03-14T09:30:00.000Z').
-- All clinic-local wall-clock values are stored as (date, minute-of-day) pairs so
-- that a timezone or DST change never silently moves a doctor's working hours.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  role           TEXT NOT NULL CHECK (role IN ('patient','doctor','admin')),
  full_name      TEXT NOT NULL,
  email          TEXT NOT NULL,
  email_norm     TEXT NOT NULL UNIQUE,           -- lowercased, used for lookup
  password_hash  TEXT NOT NULL,
  phone          TEXT,
  date_of_birth  TEXT,
  is_active      INTEGER NOT NULL DEFAULT 1,
  failed_logins  INTEGER NOT NULL DEFAULT 0,
  locked_until   TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS doctor_profiles (
  user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  specialisation  TEXT NOT NULL,
  qualification   TEXT,
  bio             TEXT,
  slot_minutes    INTEGER NOT NULL DEFAULT 20 CHECK (slot_minutes BETWEEN 5 AND 240),
  buffer_minutes  INTEGER NOT NULL DEFAULT 0 CHECK (buffer_minutes BETWEEN 0 AND 60),
  consult_fee     INTEGER NOT NULL DEFAULT 0,
  room            TEXT,
  accepting       INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_doctor_spec ON doctor_profiles(specialisation);

-- Working hours: one row per contiguous block per weekday (0 = Sunday).
CREATE TABLE IF NOT EXISTS doctor_hours (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  doctor_id   INTEGER NOT NULL REFERENCES doctor_profiles(user_id) ON DELETE CASCADE,
  weekday     INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_min   INTEGER NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min     INTEGER NOT NULL CHECK (end_min BETWEEN 1 AND 1440),
  CHECK (end_min > start_min)
);
CREATE INDEX IF NOT EXISTS idx_hours_doctor ON doctor_hours(doctor_id, weekday);

-- Leave is stored per clinic-local calendar date. Optional minute range allows
-- half-day leave; NULL range means the whole day.
CREATE TABLE IF NOT EXISTS doctor_leave (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  doctor_id   INTEGER NOT NULL REFERENCES doctor_profiles(user_id) ON DELETE CASCADE,
  leave_date  TEXT NOT NULL,                 -- YYYY-MM-DD, clinic local
  start_min   INTEGER,
  end_min     INTEGER,
  reason      TEXT,
  created_by  INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL,
  UNIQUE (doctor_id, leave_date, start_min, end_min)
);
CREATE INDEX IF NOT EXISTS idx_leave_doctor_date ON doctor_leave(doctor_id, leave_date);

CREATE TABLE IF NOT EXISTS appointments (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id         TEXT NOT NULL UNIQUE,
  doctor_id         INTEGER NOT NULL REFERENCES doctor_profiles(user_id) ON DELETE RESTRICT,
  patient_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  starts_at         TEXT NOT NULL,           -- ISO UTC
  ends_at           TEXT NOT NULL,           -- ISO UTC
  local_date        TEXT NOT NULL,           -- YYYY-MM-DD clinic local, for leave joins
  local_start_min   INTEGER NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('held','booked','completed','cancelled','expired','no_show')),
  hold_expires_at   TEXT,
  reason            TEXT,
  cancel_reason     TEXT,
  cancelled_by      INTEGER REFERENCES users(id),
  rescheduled_from  INTEGER REFERENCES appointments(id),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- THE double-booking guard. A partial unique index means the database itself
-- rejects a second live row on the same doctor+slot, whichever request loses the
-- race. Application-level "check then insert" is not relied upon.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_live_slot
  ON appointments(doctor_id, starts_at)
  WHERE status IN ('held','booked','completed','no_show');

-- A patient cannot hold two different doctors at the same instant either.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_patient_slot
  ON appointments(patient_id, starts_at)
  WHERE status IN ('held','booked','completed','no_show');

CREATE INDEX IF NOT EXISTS idx_appt_doctor_day ON appointments(doctor_id, local_date, status);
CREATE INDEX IF NOT EXISTS idx_appt_patient ON appointments(patient_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appt_hold ON appointments(status, hold_expires_at);

CREATE TABLE IF NOT EXISTS symptom_forms (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  appointment_id  INTEGER NOT NULL UNIQUE REFERENCES appointments(id) ON DELETE CASCADE,
  complaint       TEXT NOT NULL,
  body_areas      TEXT NOT NULL DEFAULT '[]',
  severity        INTEGER CHECK (severity BETWEEN 0 AND 10),
  duration_text   TEXT,
  temperature_c   REAL,
  allergies       TEXT,
  current_meds    TEXT,
  notes           TEXT,
  created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_summaries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  appointment_id  INTEGER NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('pre_visit','post_visit')),
  status          TEXT NOT NULL CHECK (status IN ('pending','ok','fallback','failed')),
  source          TEXT NOT NULL DEFAULT 'llm',   -- llm | rules | override
  model           TEXT,
  urgency         TEXT CHECK (urgency IN ('Low','Medium','High')),
  urgency_source  TEXT,                          -- llm | red_flag_override | rules
  chief_complaint TEXT,
  questions_json  TEXT NOT NULL DEFAULT '[]',
  body_text       TEXT,
  schedule_json   TEXT NOT NULL DEFAULT '[]',
  followup_json   TEXT NOT NULL DEFAULT '[]',
  red_flags_json  TEXT NOT NULL DEFAULT '[]',
  raw_response    TEXT,
  error_text      TEXT,
  latency_ms      INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (appointment_id, kind)
);

CREATE TABLE IF NOT EXISTS visit_notes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  appointment_id  INTEGER NOT NULL UNIQUE REFERENCES appointments(id) ON DELETE CASCADE,
  doctor_id       INTEGER NOT NULL REFERENCES users(id),
  diagnosis       TEXT,
  clinical_notes  TEXT NOT NULL,
  followup_days   INTEGER,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prescriptions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  appointment_id  INTEGER NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  patient_id      INTEGER NOT NULL REFERENCES users(id),
  drug            TEXT NOT NULL,
  strength        TEXT,
  per_day         INTEGER NOT NULL CHECK (per_day BETWEEN 1 AND 6),
  times_json      TEXT NOT NULL DEFAULT '[]',   -- ["08:00","20:00"] clinic local
  duration_days   INTEGER NOT NULL CHECK (duration_days BETWEEN 1 AND 180),
  with_food       TEXT,
  instructions    TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rx_patient ON prescriptions(patient_id);

CREATE TABLE IF NOT EXISTS med_reminders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  prescription_id  INTEGER NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
  patient_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  due_at           TEXT NOT NULL,             -- ISO UTC
  local_label      TEXT NOT NULL,             -- "Tue 14 Mar, 08:00"
  status           TEXT NOT NULL CHECK (status IN ('pending','notified','taken','skipped','cancelled')),
  notified_at      TEXT,
  acted_at         TEXT,
  UNIQUE (prescription_id, due_at)
);
CREATE INDEX IF NOT EXISTS idx_rem_due ON med_reminders(status, due_at);
CREATE INDEX IF NOT EXISTS idx_rem_patient ON med_reminders(patient_id, due_at);

-- Transactional outbox: nothing is emailed or pushed to Google inside a business
-- transaction. Rows are enqueued in the same commit as the state change and a
-- worker drains them with exponential backoff.
CREATE TABLE IF NOT EXISTS outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  channel         TEXT NOT NULL CHECK (channel IN ('email','calendar')),
  event_type      TEXT NOT NULL,
  dedupe_key      TEXT NOT NULL UNIQUE,
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','sent','failed','dead','skipped')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error      TEXT,
  locked_at       TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_ready ON outbox(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS calendar_links (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  appointment_id  INTEGER NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL DEFAULT 'google',
  calendar_id     TEXT NOT NULL,
  event_id        TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active','deleted')),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (appointment_id, user_id, provider)
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider       TEXT NOT NULL DEFAULT 'google',
  access_token   TEXT,
  refresh_token  TEXT,
  expires_at     TEXT,
  scope          TEXT,
  account_email  TEXT,
  revoked        INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (user_id, provider)
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL
);

-- Replayed POSTs (double-click, mobile retry) return the first response instead
-- of creating a second appointment.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key           TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL,
  endpoint      TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER,
  response_json TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revoked_tokens (
  jti         TEXT PRIMARY KEY,
  expires_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER,
  actor_role  TEXT,
  action      TEXT NOT NULL,
  entity      TEXT,
  entity_id   TEXT,
  meta_json   TEXT,
  ip          TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS rate_events (
  bucket      TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate ON rate_events(bucket, created_at);

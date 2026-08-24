'use strict';
/**
 * Availability. Slots are never stored — they are derived from working hours,
 * slot length and buffer every time. Storing a materialised slot table would
 * mean a doctor changing their hours leaves orphaned rows behind.
 */
const { db } = require('../db');
const config = require('../config');
const t = require('../lib/time');
const { badRequest, notFound } = require('../lib/errors');

const LIVE = "('held','booked','completed','no_show')";

function getDoctor(doctorId) {
  const row = db
    .prepare(
      `SELECT d.*, u.full_name, u.email, u.is_active
       FROM doctor_profiles d JOIN users u ON u.id = d.user_id
       WHERE d.user_id = ?`
    )
    .get(doctorId);
  if (!row || !row.is_active) throw notFound('That doctor is not available.');
  return row;
}

function leaveBlocksFor(doctorId, dateStr) {
  return db
    .prepare('SELECT start_min, end_min, reason FROM doctor_leave WHERE doctor_id = ? AND leave_date = ?')
    .all(doctorId, dateStr);
}

function isOnLeave(leaveRows, startMin, endMin) {
  for (const l of leaveRows) {
    if (l.start_min == null || l.end_min == null) return l; // whole-day leave
    if (startMin < l.end_min && endMin > l.start_min) return l; // overlapping half-day
  }
  return null;
}

/** Raw grid for one clinic-local date, before availability is applied. */
function buildGrid(doctor, dateStr) {
  const weekday = t.weekdayOfLocalDate(dateStr);
  const blocks = db
    .prepare('SELECT start_min, end_min FROM doctor_hours WHERE doctor_id = ? AND weekday = ? ORDER BY start_min')
    .all(doctor.user_id, weekday);

  const step = doctor.slot_minutes + doctor.buffer_minutes;
  const grid = [];
  for (const block of blocks) {
    for (let m = block.start_min; m + doctor.slot_minutes <= block.end_min; m += step) {
      const startUtc = t.localToUtc(dateStr, m);
      const endUtc = new Date(startUtc.getTime() + doctor.slot_minutes * 60000);
      grid.push({
        startMin: m,
        endMin: m + doctor.slot_minutes,
        label: t.minutesToHHMM(m),
        startsAt: startUtc.toISOString(),
        endsAt: endUtc.toISOString(),
      });
    }
  }
  return grid;
}

/**
 * @returns {{date, doctorId, slotMinutes, slots: Array}}
 * Slot state is one of: open | taken | held | leave | past | closed
 */
function availability(doctorId, dateStr, { viewerId = null } = {}) {
  if (!t.isValidLocalDate(dateStr)) throw badRequest('Use a date in YYYY-MM-DD form.');
  const doctor = getDoctor(doctorId);

  const today = t.todayLocal();
  const horizon = t.addDaysLocal(today, config.clinic.maxAdvanceDays);
  if (dateStr > horizon) {
    return { date: dateStr, doctorId, slotMinutes: doctor.slot_minutes, closedReason: 'beyond_horizon', slots: [] };
  }

  const grid = buildGrid(doctor, dateStr);
  const leaveRows = leaveBlocksFor(doctorId, dateStr);

  const taken = db
    .prepare(
      `SELECT starts_at, status, patient_id, public_id, hold_expires_at
       FROM appointments
       WHERE doctor_id = ? AND local_date = ? AND status IN ${LIVE}`
    )
    .all(doctorId, dateStr);

  const nowMs = Date.now();
  const takenMap = new Map();
  for (const a of taken) {
    // A hold whose clock has run out is treated as free even before the reaper
    // sweeps it, so the UI never shows a phantom lock.
    if (a.status === 'held' && a.hold_expires_at && new Date(a.hold_expires_at).getTime() <= nowMs) continue;
    takenMap.set(a.starts_at, a);
  }

  const minBookable = nowMs + config.clinic.minLeadMinutes * 60000;

  const slots = grid.map((slot) => {
    const startMs = new Date(slot.startsAt).getTime();
    const leave = isOnLeave(leaveRows, slot.startMin, slot.endMin);
    const busy = takenMap.get(slot.startsAt);
    let state = 'open';
    let note = null;

    if (busy) {
      state = busy.status === 'held' ? 'held' : 'taken';
      if (viewerId && busy.patient_id === viewerId) {
        state = 'yours';
        note = busy.public_id;
      }
    } else if (leave) {
      state = 'leave';
      note = leave.reason || 'Doctor on leave';
    } else if (startMs < minBookable) {
      state = 'past';
      note = startMs < nowMs ? 'Already passed' : `Needs ${config.clinic.minLeadMinutes} min notice`;
    } else if (!doctor.accepting) {
      state = 'closed';
      note = 'Not accepting new bookings';
    }

    return {
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
      label: slot.label,
      state,
      note,
      holdExpiresAt: busy && busy.status === 'held' ? busy.hold_expires_at : null,
    };
  });

  return {
    date: dateStr,
    doctorId,
    doctorName: doctor.full_name,
    slotMinutes: doctor.slot_minutes,
    timezone: t.TZ,
    openCount: slots.filter((s) => s.state === 'open').length,
    slots,
  };
}

/** Next N days with an open-slot count each — powers the date strip. */
function outlook(doctorId, fromDate, days = 14) {
  const out = [];
  let cursor = fromDate;
  for (let i = 0; i < days; i += 1) {
    const day = availability(doctorId, cursor);
    out.push({ date: cursor, open: day.openCount, weekday: t.weekdayOfLocalDate(cursor) });
    cursor = t.addDaysLocal(cursor, 1);
  }
  return out;
}

/** Validates that a requested instant is a real, bookable slot for this doctor. */
function resolveSlot(doctorId, startsAtIso) {
  const doctor = getDoctor(doctorId);
  const start = new Date(startsAtIso);
  if (Number.isNaN(start.getTime())) throw badRequest('That appointment time is not a valid date-time.');
  if (start.getTime() % 60000 !== 0) throw badRequest('Appointment times are aligned to whole minutes.');

  const local = t.utcToLocal(start);
  const grid = buildGrid(doctor, local.date);
  const match = grid.find((s) => s.startsAt === start.toISOString());
  if (!match) throw badRequest('That time is not one of this doctor’s slots.');

  const nowMs = Date.now();
  if (start.getTime() < nowMs + config.clinic.minLeadMinutes * 60000) {
    throw badRequest(`Book at least ${config.clinic.minLeadMinutes} minutes ahead.`);
  }
  const horizon = t.addDaysLocal(t.todayLocal(), config.clinic.maxAdvanceDays);
  if (local.date > horizon) {
    throw badRequest(`Bookings open ${config.clinic.maxAdvanceDays} days ahead.`);
  }
  if (!doctor.accepting) throw badRequest('This doctor is not accepting new bookings.');

  const leave = isOnLeave(leaveBlocksFor(doctorId, local.date), match.startMin, match.endMin);
  if (leave) throw badRequest(`Dr ${doctor.full_name} is on leave then.`);

  return {
    doctor,
    startsAt: match.startsAt,
    endsAt: match.endsAt,
    localDate: local.date,
    localStartMin: match.startMin,
  };
}

function listDoctors({ specialisation, query } = {}) {
  const where = ['u.is_active = 1'];
  const params = [];
  if (specialisation) {
    where.push('LOWER(d.specialisation) = LOWER(?)');
    params.push(specialisation);
  }
  if (query) {
    where.push('(LOWER(u.full_name) LIKE ? OR LOWER(d.specialisation) LIKE ?)');
    params.push(`%${query.toLowerCase()}%`, `%${query.toLowerCase()}%`);
  }
  return db
    .prepare(
      `SELECT d.user_id AS id, u.full_name, d.specialisation, d.qualification, d.bio,
              d.slot_minutes, d.consult_fee, d.room, d.accepting
       FROM doctor_profiles d JOIN users u ON u.id = d.user_id
       WHERE ${where.join(' AND ')}
       ORDER BY d.specialisation, u.full_name`
    )
    .all(...params);
}

const specialisations = () =>
  db
    .prepare(
      `SELECT d.specialisation AS name, COUNT(*) AS doctors
       FROM doctor_profiles d JOIN users u ON u.id = d.user_id
       WHERE u.is_active = 1 GROUP BY d.specialisation ORDER BY d.specialisation`
    )
    .all();

module.exports = { availability, outlook, resolveSlot, listDoctors, specialisations, getDoctor, buildGrid, leaveBlocksFor, isOnLeave };

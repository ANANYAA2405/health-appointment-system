'use strict';
/**
 * Seeds a small but realistic clinic: three specialisations, four doctors with
 * different slot lengths, a handful of patients, one already-completed visit
 * with a live prescription, and one leave day.
 *
 * Idempotent — running it twice will not duplicate anything.
 */
const { db } = require('../src/db');
const auth = require('../src/lib/auth');
const t = require('../src/lib/time');
const booking = require('../src/services/booking');
const visits = require('../src/services/visits');
const llm = require('../src/services/llm');
const slots = require('../src/services/slots');

const now = t.nowIso();

function upsertUser({ role, name, email, password, phone }) {
  const norm = email.toLowerCase();
  const existing = db.prepare('SELECT * FROM users WHERE email_norm = ?').get(norm);
  if (existing) return existing.id;
  return db.prepare(
    `INSERT INTO users (role, full_name, email, email_norm, password_hash, phone, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(role, name, email, norm, auth.hashPassword(password), phone || null, now, now).lastInsertRowid;
}

function upsertDoctor(user, profile, hours) {
  const id = upsertUser(user);
  const exists = db.prepare('SELECT 1 FROM doctor_profiles WHERE user_id = ?').get(id);
  if (!exists) {
    db.prepare(
      `INSERT INTO doctor_profiles
         (user_id, specialisation, qualification, bio, slot_minutes, buffer_minutes, consult_fee, room, accepting, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(id, profile.specialisation, profile.qualification, profile.bio,
      profile.slotMinutes, profile.bufferMinutes || 0, profile.fee, profile.room, now, now);
    const stmt = db.prepare('INSERT INTO doctor_hours (doctor_id, weekday, start_min, end_min) VALUES (?, ?, ?, ?)');
    for (const h of hours) {
      stmt.run(id, h.weekday, t.hhmmToMinutes(h.start), t.hhmmToMinutes(h.end));
    }
  }
  return id;
}

const weekdays = [1, 2, 3, 4, 5];
const sixDays = [1, 2, 3, 4, 5, 6];

const adminId = upsertUser({
  role: 'admin', name: 'Ravi Menon', email: 'admin@meridian.example', password: 'admin-demo-2026',
});

const drAnita = upsertDoctor(
  { role: 'doctor', name: 'Anita Rao', email: 'anita.rao@meridian.example', password: 'doctor-demo-2026' },
  { specialisation: 'General Medicine', qualification: 'MBBS, MD', room: 'Consulting 1', slotMinutes: 20, fee: 600,
    bio: 'General practice, chronic disease follow-up, and everything that does not fit anywhere else.' },
  [...sixDays.map((d) => ({ weekday: d, start: '09:00', end: '13:00' })),
    ...weekdays.map((d) => ({ weekday: d, start: '17:00', end: '19:40' }))]
);

const drSameer = upsertDoctor(
  { role: 'doctor', name: 'Sameer Iyer', email: 'sameer.iyer@meridian.example', password: 'doctor-demo-2026' },
  { specialisation: 'Cardiology', qualification: 'MBBS, DM Cardiology', room: 'Consulting 3', slotMinutes: 30, bufferMinutes: 5, fee: 1200,
    bio: 'Chest pain, blood pressure, rhythm problems, and post-procedure review.' },
  weekdays.map((d) => ({ weekday: d, start: '10:00', end: '14:00' }))
);

const drFatima = upsertDoctor(
  { role: 'doctor', name: 'Fatima Sheikh', email: 'fatima.sheikh@meridian.example', password: 'doctor-demo-2026' },
  { specialisation: 'Paediatrics', qualification: 'MBBS, DCH', room: 'Consulting 2', slotMinutes: 15, fee: 700,
    bio: 'Newborn checks, vaccinations, fevers, and worried first-time parents.' },
  [...sixDays.map((d) => ({ weekday: d, start: '09:30', end: '12:30' })),
    { weekday: 2, start: '16:00', end: '18:00' }, { weekday: 4, start: '16:00', end: '18:00' }]
);

const drJoseph = upsertDoctor(
  { role: 'doctor', name: 'Joseph Thomas', email: 'joseph.thomas@meridian.example', password: 'doctor-demo-2026' },
  { specialisation: 'Dermatology', qualification: 'MBBS, MD Dermatology', room: 'Consulting 4', slotMinutes: 20, fee: 900,
    bio: 'Skin, hair and nails, including allergy patch testing.' },
  [{ weekday: 1, start: '11:00', end: '15:00' }, { weekday: 3, start: '11:00', end: '15:00' }, { weekday: 5, start: '11:00', end: '15:00' }]
);

const priya = upsertUser({ role: 'patient', name: 'Priya Nair', email: 'priya@example.com', password: 'patient-demo-2026', phone: '+91 90000 11111' });
const arjun = upsertUser({ role: 'patient', name: 'Arjun Desai', email: 'arjun@example.com', password: 'patient-demo-2026' });
const meera = upsertUser({ role: 'patient', name: 'Meera Krishnan', email: 'meera@example.com', password: 'patient-demo-2026' });

/* ---------------------------- sample appointments ------------------------- */

function firstOpen(doctorId, fromDate, skip = 0) {
  let cursor = fromDate;
  let seen = 0;
  for (let i = 0; i < 14; i += 1) {
    const day = slots.availability(doctorId, cursor);
    for (const s of day.slots) {
      if (s.state === 'open') {
        if (seen === skip) return s.startsAt;
        seen += 1;
      }
    }
    cursor = t.addDaysLocal(cursor, 1);
  }
  return null;
}

async function seedAppointment(patientId, doctorId, form, skip) {
  const existing = db
    .prepare("SELECT COUNT(*) AS n FROM appointments WHERE patient_id = ? AND doctor_id = ? AND status IN ('booked','completed')")
    .get(patientId, doctorId).n;
  if (existing) return null;

  const startsAt = firstOpen(doctorId, t.todayLocal(), skip);
  if (!startsAt) return null;
  const hold = booking.holdSlot({ patientId, doctorId, startsAt, reason: form.complaint.slice(0, 100) });
  const { appointment } = booking.confirmHold({ patientId, ref: hold.publicId, form });
  await llm.generatePreVisit(appointment.id);
  return appointment;
}

(async function run() {
  await seedAppointment(priya, drAnita, {
    complaint: 'Burning feeling when passing urine for four days, going more often than usual, slight lower back ache.',
    bodyAreas: ['Stomach', 'Back'], severity: 6, durationText: '4 days',
    temperatureC: 37.8, allergies: 'None known', currentMeds: 'None',
    notes: 'Drinking a lot of water but it is not helping.',
  }, 1);

  await seedAppointment(arjun, drSameer, {
    complaint: 'Chest tightness when climbing stairs over the last two weeks, goes away after resting a few minutes.',
    bodyAreas: ['Chest', 'Heart'], severity: 7, durationText: 'Two weeks',
    temperatureC: null, allergies: 'Penicillin', currentMeds: 'Amlodipine 5 mg at night',
    notes: 'Father had a heart attack at 58.',
  }, 0);

  await seedAppointment(meera, drFatima, {
    complaint: 'My son has had a runny nose and a mild cough for three days, still eating and playing normally.',
    bodyAreas: ['Nose / sinuses', 'Throat'], severity: 3, durationText: '3 days',
    temperatureC: 37.4, allergies: 'None', currentMeds: 'Paracetamol syrup once yesterday',
    notes: 'Wanted to check before starting playschool again.',
  }, 2);

  /* A completed visit so the post-visit summary and dose board are populated. */
  const done = db
    .prepare("SELECT COUNT(*) AS n FROM appointments WHERE patient_id = ? AND status = 'completed'")
    .get(priya).n;
  if (!done) {
    const past = new Date(Date.now() - 26 * 3600 * 1000);
    const local = t.utcToLocal(past);
    const aligned = t.localToUtc(local.date, Math.floor(local.minute / 20) * 20);
    const end = new Date(aligned.getTime() + 20 * 60000);
    const publicRef = 'SEED-DEMO';
    const exists = db.prepare('SELECT id FROM appointments WHERE public_id = ?').get(publicRef);
    if (!exists) {
      const id = db.prepare(
        `INSERT INTO appointments
           (public_id, doctor_id, patient_id, starts_at, ends_at, local_date, local_start_min,
            status, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'booked', ?, ?, ?)`
      ).run(publicRef, drAnita, priya, aligned.toISOString(), end.toISOString(),
        t.utcToLocal(aligned).date, t.utcToLocal(aligned).minute,
        'Sore throat and fever', now, now).lastInsertRowid;
      db.prepare(
        `INSERT INTO symptom_forms (appointment_id, complaint, body_areas, severity, duration_text, temperature_c, allergies, current_meds, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, 'Sore throat, fever and body ache since two days.', JSON.stringify(['Throat', 'Whole body']),
        5, '2 days', 38.4, 'None known', 'None', 'Hard to swallow solid food.', now);
      await llm.generatePreVisit(id);

      visits.completeVisit({
        actor: { id: drAnita, role: 'doctor' },
        ref: publicRef,
        diagnosis: 'Acute pharyngitis, likely viral',
        clinicalNotes: 'Throat erythematous, no exudate, no cervical lymphadenopathy. Chest clear. Temp 38.4. Advised supportive care, fluids, and paracetamol as needed. Return if fever persists beyond 3 more days or swallowing becomes impossible.',
        followupDays: 4,
        prescriptions: [
          { drug: 'Paracetamol', strength: '500 mg', perDay: 3, times: ['08:00', '14:00', '20:00'], durationDays: 4, withFood: 'after food', instructions: 'Only if fever or pain.' },
          { drug: 'Warm saline gargle', perDay: 2, times: ['09:00', '21:00'], durationDays: 5, withFood: null, instructions: 'Half a teaspoon of salt in warm water.' },
        ],
      });
      const summary = await llm.generatePostVisit(id);
      if (summary) visits.enqueueVisitSummaryEmail(id, summary);
    }
  }

  /* A future leave day on the dermatologist so leave handling is visible. */
  const leaveDate = t.addDaysLocal(t.todayLocal(), 9);
  db.prepare(
    `INSERT OR IGNORE INTO doctor_leave (doctor_id, leave_date, start_min, end_min, reason, created_by, created_at)
     VALUES (?, ?, NULL, NULL, ?, ?, ?)`
  ).run(drJoseph, leaveDate, 'Conference', adminId, now);

  console.log('Seeded.\n');
  console.log('  Admin    admin@meridian.example            / admin-demo-2026');
  console.log('  Doctor   anita.rao@meridian.example        / doctor-demo-2026');
  console.log('  Doctor   sameer.iyer@meridian.example      / doctor-demo-2026');
  console.log('  Doctor   fatima.sheikh@meridian.example    / doctor-demo-2026');
  console.log('  Doctor   joseph.thomas@meridian.example    / doctor-demo-2026');
  console.log('  Patient  priya@example.com                 / patient-demo-2026');
  console.log('  Patient  arjun@example.com                 / patient-demo-2026');
  console.log('  Patient  meera@example.com                 / patient-demo-2026');
  console.log('\nChange these before deploying anywhere real.');
  process.exit(0);
})();

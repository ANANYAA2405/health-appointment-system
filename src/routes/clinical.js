'use strict';
const express = require('express');
const { db } = require('../db');
const v = require('../lib/validate');
const t = require('../lib/time');
const { badRequest, notFound } = require('../lib/errors');
const { requireAuth, requireRole } = require('../lib/auth');
const { wrap, idempotency, audit } = require('../lib/http');
const booking = require('../services/booking');
const visits = require('../services/visits');
const llm = require('../services/llm');

const router = express.Router();

/* ------------------------------ doctor board ------------------------------ */

/**
 * The doctor's day, grouped into triage lanes rather than a flat time list.
 * A chronological list makes a doctor scan twelve rows to find the one that
 * needs to be seen first; the lane does that scan for them.
 */
router.get('/doctor/board', requireAuth, requireRole('doctor', 'admin'), wrap(async (req, res) => {
  const doctorId = req.user.role === 'admin'
    ? v.int(req.query.doctorId, 'Doctor', { min: 1 })
    : req.user.id;
  const date = v.str(req.query.date, 'Date', { required: false, max: 10 }) || t.todayLocal();
  if (!t.isValidLocalDate(date)) throw badRequest('Use a date in YYYY-MM-DD form.');

  const appointments = booking.listForDoctor(doctorId, date);
  const lanes = { High: [], Medium: [], Low: [], Unrated: [] };
  for (const a of appointments) {
    lanes[a.urgency && lanes[a.urgency] ? a.urgency : 'Unrated'].push(a);
  }

  const counts = db
    .prepare(
      `SELECT status, COUNT(*) AS n FROM appointments
       WHERE doctor_id = ? AND local_date = ? GROUP BY status`
    )
    .all(doctorId, date);

  res.json({
    date,
    doctorId,
    lanes,
    total: appointments.length,
    counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    nextUp: appointments.find((a) => a.status === 'booked' && new Date(a.startsAt).getTime() > Date.now()) || null,
  });
}));

/** Everything the doctor should have read before the patient sits down. */
router.get('/doctor/brief/:ref', requireAuth, requireRole('doctor', 'admin'), wrap(async (req, res) => {
  const ref = v.str(req.params.ref, 'Reference', { max: 20 });
  const appt = booking.byPublicId(ref);
  booking.assertVisible(appt, req.user);

  const history = db
    .prepare(
      `SELECT a.public_id, a.starts_at, a.status, n.diagnosis
       FROM appointments a LEFT JOIN visit_notes n ON n.appointment_id = a.id
       WHERE a.patient_id = ? AND a.id != ? AND a.status IN ('completed','no_show')
       ORDER BY a.starts_at DESC LIMIT 5`
    )
    .all(appt.patientId, appt.id);

  res.json({
    appointment: appt,
    symptomForm: booking.getSymptomForm(appt.id),
    preVisit: llm.getSummary(appt.id, 'pre_visit'),
    postVisit: llm.getSummary(appt.id, 'post_visit'),
    visitNote: visits.visitNote(appt.id),
    prescriptions: visits.prescriptionsFor(appt.id),
    adherence: visits.adherence(appt.patientId),
    history,
  });
}));

/* ------------------------------ visit filing ------------------------------ */

router.post('/doctor/visits/:ref', requireAuth, requireRole('doctor', 'admin'),
  idempotency('visit'), wrap(async (req, res) => {
    const ref = v.str(req.params.ref, 'Reference', { max: 20 });
    const diagnosis = v.str(req.body.diagnosis, 'Diagnosis', { required: false, max: 300 });
    const clinicalNotes = v.str(req.body.clinicalNotes, 'Clinical notes', { min: 10, max: 6000 });
    const followupDays = v.int(req.body.followupDays, 'Follow-up in days', {
      required: false, fallback: null, min: 0, max: 365,
    });

    const raw = Array.isArray(req.body.prescriptions) ? req.body.prescriptions : [];
    if (raw.length > 15) throw badRequest('That is more than 15 medicines — please split the prescription.');
    const prescriptions = raw.map((p, i) => ({
      drug: v.str(p.drug, `Medicine ${i + 1} name`, { min: 2, max: 120 }),
      strength: v.str(p.strength, `Medicine ${i + 1} strength`, { required: false, max: 60 }),
      perDay: v.int(p.perDay, `Medicine ${i + 1} doses per day`, { min: 1, max: 6 }),
      times: v.list(p.times, `Medicine ${i + 1} times`, { max: 6, itemMax: 5 }),
      durationDays: v.int(p.durationDays, `Medicine ${i + 1} duration`, { min: 1, max: 180 }),
      withFood: v.oneOf(p.withFood, `Medicine ${i + 1} food note`,
        ['before food', 'with food', 'after food', 'empty stomach'], { required: false, fallback: null }),
      instructions: v.str(p.instructions, `Medicine ${i + 1} instructions`, { required: false, max: 400 }),
    }));

    const result = visits.completeVisit({
      actor: req.user, ref, diagnosis, clinicalNotes, followupDays, prescriptions,
    });
    audit(req, 'visit.complete', 'appointment', ref, { prescriptions: prescriptions.length });

    // Generate the patient-facing rewrite in the background, then email it.
    setImmediate(async () => {
      try {
        const summary = await llm.generatePostVisit(result.appointment.id, { userId: req.user.id });
        if (summary) visits.enqueueVisitSummaryEmail(result.appointment.id, summary);
      } catch (err) {
        console.error('[llm] post-visit failed:', err.message);
      }
    });

    res.status(201).json({
      appointment: result.appointment,
      scheduledDoses: result.scheduledDoses,
      summaryState: 'generating',
    });
  }));

/* ---------------------------- patient medicines --------------------------- */

router.get('/medicines', requireAuth, requireRole('patient'), wrap(async (req, res) => {
  const days = v.int(req.query.days, 'Days', { required: false, fallback: 3, min: 1, max: 14 });
  res.json({
    doses: visits.doseBoard(req.user.id, { days }),
    adherence: visits.adherence(req.user.id),
    timezone: t.TZ,
  });
}));

router.post('/medicines/:id/:action', requireAuth, requireRole('patient'), wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Dose', { min: 1 });
  const action = v.oneOf(req.params.action, 'Action', ['taken', 'skipped']);
  res.json(visits.markDose({ patientId: req.user.id, doseId: id, action }));
}));

/** A patient's own thread: appointments, prescriptions, doses, in one call. */
router.get('/me/thread', requireAuth, requireRole('patient'), wrap(async (req, res) => {
  const appointments = booking.listForPatient(req.user.id, { scope: 'all' });
  const withSummaries = appointments.map((a) => {
    const pre = llm.getSummary(a.id, 'pre_visit');
    const post = llm.getSummary(a.id, 'post_visit');
    return {
      ...a,
      urgency: pre ? pre.urgency : null,
      hasSummary: Boolean(post),
      postSummary: post ? { status: post.status, summary: post.summary, followup: post.followup } : null,
      prescriptions: visits.prescriptionsFor(a.id),
    };
  });
  const next = withSummaries.find((a) => a.status === 'booked' && new Date(a.startsAt).getTime() > Date.now());
  res.json({
    next: next || null,
    appointments: withSummaries,
    doses: visits.doseBoard(req.user.id, { days: 2 }),
    adherence: visits.adherence(req.user.id),
  });
}));

module.exports = router;

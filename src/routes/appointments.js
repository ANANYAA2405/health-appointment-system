'use strict';
const express = require('express');
const config = require('../config');
const v = require('../lib/validate');
const t = require('../lib/time');
const { badRequest, notFound } = require('../lib/errors');
const { requireAuth, requireRole } = require('../lib/auth');
const { wrap, rateLimit, idempotency, audit } = require('../lib/http');
const slots = require('../services/slots');
const booking = require('../services/booking');
const llm = require('../services/llm');
const visits = require('../services/visits');
const calendar = require('../services/calendar');

const router = express.Router();

/* ------------------------------- directory -------------------------------- */

router.get('/specialisations', wrap(async (_req, res) => {
  res.json({ specialisations: slots.specialisations() });
}));

router.get('/doctors', wrap(async (req, res) => {
  const specialisation = v.str(req.query.specialisation, 'Specialisation', { required: false, max: 80 });
  const query = v.str(req.query.q, 'Search', { required: false, max: 80 });
  res.json({ doctors: slots.listDoctors({ specialisation, query }) });
}));

router.get('/doctors/:id/availability', wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Doctor id', { min: 1 });
  const date = v.str(req.query.date, 'Date', { required: false, max: 10 }) || t.todayLocal();
  res.json(slots.availability(id, date, { viewerId: req.user ? req.user.id : null }));
}));

router.get('/doctors/:id/outlook', wrap(async (req, res) => {
  const id = v.int(req.params.id, 'Doctor id', { min: 1 });
  const from = v.str(req.query.from, 'From', { required: false, max: 10 }) || t.todayLocal();
  const days = v.int(req.query.days, 'Days', { required: false, fallback: 14, min: 1, max: 30 });
  if (!t.isValidLocalDate(from)) throw badRequest('Use a date in YYYY-MM-DD form.');
  res.json({ days: slots.outlook(id, from, days) });
}));

/* --------------------------------- holds ---------------------------------- */

const holdLimiter = rateLimit({
  name: 'hold', limit: 30, windowSeconds: 600,
  keyFn: (req) => (req.user ? `u${req.user.id}` : req.ip),
});

router.post('/holds', requireAuth, requireRole('patient'), holdLimiter,
  idempotency('holds'), wrap(async (req, res) => {
    const doctorId = v.int(req.body.doctorId, 'Doctor', { min: 1 });
    const startsAt = v.iso(req.body.startsAt, 'Appointment time').toISOString();
    const reason = v.str(req.body.reason, 'Reason', { required: false, max: 120 });

    const appt = booking.holdSlot({ patientId: req.user.id, doctorId, startsAt, reason });
    audit(req, 'appointment.hold', 'appointment', appt.publicId, { doctorId, startsAt });
    res.status(201).json({
      hold: {
        publicId: appt.publicId,
        doctorId: appt.doctorId,
        doctorName: appt.doctorName,
        startsAt: appt.startsAt,
        endsAt: appt.endsAt,
        label: appt.label,
        expiresAt: appt.holdExpiresAt,
        secondsRemaining: Math.max(0, Math.round((new Date(appt.holdExpiresAt) - Date.now()) / 1000)),
      },
    });
  }));

router.delete('/holds/:ref', requireAuth, requireRole('patient'), wrap(async (req, res) => {
  const ref = v.str(req.params.ref, 'Reference', { max: 20 });
  res.json(booking.releaseHold({ patientId: req.user.id, ref }));
}));

/* -------------------------------- confirm --------------------------------- */

router.post('/holds/:ref/confirm', requireAuth, requireRole('patient'),
  idempotency('confirm'), wrap(async (req, res) => {
    const ref = v.str(req.params.ref, 'Reference', { max: 20 });
    const body = req.body || {};
    const form = {
      complaint: v.str(body.complaint, 'What brings you in', { min: 4, max: 1000 }),
      bodyAreas: v.list(body.bodyAreas, 'Body areas', { max: 12, itemMax: 40 }),
      severity: v.int(body.severity, 'Severity', { required: false, fallback: null, min: 0, max: 10 }),
      durationText: v.str(body.durationText, 'How long', { required: false, max: 120 }),
      temperatureC: v.num(body.temperatureC, 'Temperature', { min: 30, max: 45 }),
      allergies: v.str(body.allergies, 'Allergies', { required: false, max: 500 }),
      currentMeds: v.str(body.currentMeds, 'Current medicines', { required: false, max: 800 }),
      notes: v.str(body.notes, 'Anything else', { required: false, max: 2000 }),
    };

    const { appointment, alreadyBooked } = booking.confirmHold({ patientId: req.user.id, ref, form });
    audit(req, 'appointment.confirm', 'appointment', appointment.publicId);

    // Fire-and-forget: the booking is already committed and emailed. A slow or
    // dead model must never make the patient wait or see a failure.
    if (!alreadyBooked) {
      setImmediate(() => {
        llm.generatePreVisit(appointment.id, { userId: req.user.id })
          .catch((err) => console.error('[llm] pre-visit failed:', err.message));
      });
    }

    res.status(alreadyBooked ? 200 : 201).json({
      appointment: {
        publicId: appointment.publicId,
        doctorName: appointment.doctorName,
        specialisation: appointment.specialisation,
        startsAt: appointment.startsAt,
        label: appointment.label,
        status: appointment.status,
        room: appointment.room,
      },
      summaryState: 'generating',
      alreadyBooked,
    });
  }));

/* --------------------------------- reads ---------------------------------- */

router.get('/appointments', requireAuth, wrap(async (req, res) => {
  const scope = v.oneOf(req.query.scope, 'Scope', ['all', 'upcoming', 'past'], { required: false, fallback: 'all' });
  if (req.user.role === 'patient') {
    return res.json({ appointments: booking.listForPatient(req.user.id, { scope }) });
  }
  if (req.user.role === 'doctor') {
    const date = v.str(req.query.date, 'Date', { required: false, max: 10 }) || t.todayLocal();
    return res.json({ date, appointments: booking.listForDoctor(req.user.id, date) });
  }
  const date = v.str(req.query.date, 'Date', { required: false, max: 10 }) || t.todayLocal();
  const doctorId = v.int(req.query.doctorId, 'Doctor', { required: false, fallback: null, min: 1 });
  if (!doctorId) throw badRequest('Admins must pass a doctorId to list a day.');
  res.json({ date, appointments: booking.listForDoctor(doctorId, date) });
}));

/** The care thread: one appointment with everything attached to it. */
router.get('/appointments/:ref', requireAuth, wrap(async (req, res) => {
  const ref = v.str(req.params.ref, 'Reference', { max: 20 });
  const appt = booking.byPublicId(ref);
  booking.assertVisible(appt, req.user);

  const pre = llm.getSummary(appt.id, 'pre_visit');
  const post = llm.getSummary(appt.id, 'post_visit');
  const isClinician = req.user.role !== 'patient';

  res.json({
    appointment: appt,
    symptomForm: booking.getSymptomForm(appt.id),
    // Patients see the plain-language summary; the doctor-facing triage brief
    // and raw model output stay on the clinical side.
    preVisit: pre
      ? isClinician
        ? pre
        : { status: pre.status, urgency: pre.urgency, chiefComplaint: pre.chiefComplaint }
      : null,
    postVisit: post,
    visitNote: isClinician ? visits.visitNote(appt.id) : null,
    prescriptions: visits.prescriptionsFor(appt.id),
    calendar: {
      googleConnected: calendar.isConnected(req.user.id),
      icsUrl: `/api/calendar/${appt.publicId}.ics`,
    },
    canCancel: ['booked', 'held'].includes(appt.status),
    canReschedule: appt.status === 'booked',
  });
}));

/* ---------------------------- change / withdraw --------------------------- */

router.post('/appointments/:ref/cancel', requireAuth, wrap(async (req, res) => {
  const ref = v.str(req.params.ref, 'Reference', { max: 20 });
  const reason = v.str(req.body.reason, 'Reason', { required: false, max: 200 });
  const result = booking.cancelAppointment({ actor: req.user, ref, reason });
  audit(req, 'appointment.cancel', 'appointment', ref, { reason });
  res.json(result);
}));

router.post('/appointments/:ref/reschedule', requireAuth,
  idempotency('reschedule'), wrap(async (req, res) => {
    const ref = v.str(req.params.ref, 'Reference', { max: 20 });
    const startsAt = v.iso(req.body.startsAt, 'New time').toISOString();
    const doctorId = v.int(req.body.doctorId, 'Doctor', { required: false, fallback: null, min: 1 });
    const result = booking.rescheduleAppointment({ actor: req.user, ref, startsAt, doctorId });
    audit(req, 'appointment.reschedule', 'appointment', ref, { to: result.appointment.publicId });
    res.json(result);
  }));

/** Regenerate a summary by hand — for the "the model was having a bad day" case. */
router.post('/appointments/:ref/summary/:kind/retry', requireAuth,
  requireRole('doctor', 'admin'), wrap(async (req, res) => {
    const ref = v.str(req.params.ref, 'Reference', { max: 20 });
    const kind = v.oneOf(req.params.kind, 'Kind', ['pre_visit', 'post_visit']);
    const appt = booking.byPublicId(ref);
    booking.assertVisible(appt, req.user);
    const result = kind === 'pre_visit'
      ? await llm.generatePreVisit(appt.id, { userId: req.user.id })
      : await llm.generatePostVisit(appt.id, { userId: req.user.id });
    if (!result) throw notFound('There is nothing to summarise yet.');
    if (kind === 'post_visit') visits.enqueueVisitSummaryEmail(appt.id, result);
    audit(req, 'summary.retry', 'appointment', ref, { kind });
    res.json({ summary: llm.getSummary(appt.id, kind) });
  }));

module.exports = router;

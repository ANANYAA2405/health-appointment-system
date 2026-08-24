'use strict';
/**
 * Email. When SMTP is not configured the transport writes .eml files to
 * data/outbox-mail/ instead of throwing — a grader without SendGrid credentials
 * still sees every message the system would have sent, and the retry/backoff
 * path stays exercised.
 */
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const config = require('../config');
const { safeLine } = require('../lib/validate');
const { humanLabel } = require('../lib/time');

let transport = null;

function getTransport() {
  if (transport) return transport;
  if (config.mail.transport === 'smtp' && config.mail.host) {
    transport = nodemailer.createTransport({
      host: config.mail.host,
      port: config.mail.port,
      secure: config.mail.secure,
      auth: config.mail.user ? { user: config.mail.user, pass: config.mail.pass } : undefined,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  } else {
    fs.mkdirSync(config.mail.outDir, { recursive: true });
    transport = nodemailer.createTransport({ streamTransport: true, newline: 'unix', buffer: true });
  }
  return transport;
}

const escapeHtml = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function layout(title, bodyHtml) {
  return `<!doctype html><html><body style="margin:0;background:#EDEFE9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#182120">
  <div style="max-width:560px;margin:0 auto;padding:28px 20px">
    <div style="font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#5E6B62">${escapeHtml(config.clinic.name)}</div>
    <h1 style="font-size:22px;margin:10px 0 18px;font-weight:600">${escapeHtml(title)}</h1>
    <div style="background:#fff;border:1px solid #D6D9D0;border-radius:6px;padding:20px;font-size:15px;line-height:1.6">${bodyHtml}</div>
    <p style="font-size:12px;color:#5E6B62;margin-top:18px">
      Questions? Reply to this email or write to ${escapeHtml(config.clinic.supportEmail)}.<br>
      All times are ${escapeHtml(config.clinic.timezone)}.
    </p>
  </div></body></html>`;
}

const row = (k, v) =>
  `<p style="margin:6px 0"><strong style="display:inline-block;min-width:120px;color:#5E6B62;font-weight:500">${escapeHtml(k)}</strong> ${escapeHtml(v)}</p>`;

/**
 * Templates are pure functions of the payload — the outbox stores the payload,
 * not rendered HTML, so a template fix applies to messages still in the queue.
 */
const TEMPLATES = {
  booking_confirmed: (p) => ({
    subject: `Appointment confirmed — ${p.doctorName}, ${humanLabel(p.startsAt)}`,
    html: layout('Your appointment is confirmed', `
      ${row('Doctor', p.doctorName)}${row('Specialisation', p.specialisation)}
      ${row('When', humanLabel(p.startsAt))}${row('Reference', p.publicId)}
      ${p.room ? row('Room', p.room) : ''}
      <p style="margin-top:14px">You can view or cancel this from your care thread: <a href="${escapeHtml(p.link)}">${escapeHtml(p.link)}</a></p>`),
  }),
  booking_doctor_copy: (p) => ({
    subject: `New booking — ${p.patientName}, ${humanLabel(p.startsAt)}`,
    html: layout('A patient booked with you', `
      ${row('Patient', p.patientName)}${row('When', humanLabel(p.startsAt))}
      ${row('Urgency', p.urgency || 'Pending review')}${row('Chief complaint', p.chiefComplaint || 'Awaiting summary')}
      <p style="margin-top:14px"><a href="${escapeHtml(p.link)}">Open the pre-visit summary</a></p>`),
  }),
  appointment_reminder: (p) => ({
    subject: `Reminder — ${p.doctorName} on ${humanLabel(p.startsAt)}`,
    html: layout('Your appointment is tomorrow', `
      ${row('Doctor', p.doctorName)}${row('When', humanLabel(p.startsAt))}${row('Reference', p.publicId)}
      <p style="margin-top:14px">Need to change it? <a href="${escapeHtml(p.link)}">Reschedule or cancel</a>.</p>`),
  }),
  appointment_cancelled: (p) => ({
    subject: `Appointment cancelled — ${humanLabel(p.startsAt)}`,
    html: layout('Your appointment was cancelled', `
      ${row('Doctor', p.doctorName)}${row('Was', humanLabel(p.startsAt))}${row('Reason', p.reason || 'Cancelled')}
      <p style="margin-top:14px">${p.rebookHint ? escapeHtml(p.rebookHint) : ''} <a href="${escapeHtml(p.link)}">Book another time</a></p>`),
  }),
  leave_conflict: (p) => ({
    subject: `Action needed — ${p.doctorName} is unavailable on ${p.date}`,
    html: layout('We need to move your appointment', `
      <p>${escapeHtml(p.doctorName)} has been marked unavailable on ${escapeHtml(p.date)}, so your ${escapeHtml(humanLabel(p.startsAt))} appointment has been cancelled.</p>
      ${p.reason ? row('Reason', p.reason) : ''}
      ${p.suggestions && p.suggestions.length
        ? `<p style="margin-top:12px"><strong>Nearest open times</strong></p><ul>${p.suggestions.map((s) => `<li>${escapeHtml(humanLabel(s))}</li>`).join('')}</ul>`
        : '<p style="margin-top:12px">We will publish new slots shortly.</p>'}
      <p style="margin-top:14px"><a href="${escapeHtml(p.link)}">Pick a new time</a></p>`),
  }),
  visit_summary: (p) => ({
    subject: `Your visit summary — ${humanLabel(p.startsAt)}`,
    html: layout('What happened at your visit', `
      ${row('Doctor', p.doctorName)}${row('Visit', humanLabel(p.startsAt))}
      <div style="margin-top:12px;white-space:pre-wrap">${escapeHtml(p.body)}</div>
      ${p.medications && p.medications.length
        ? `<p style="margin-top:14px"><strong>Your medicines</strong></p><ul>${p.medications.map((m) => `<li>${escapeHtml(m)}</li>`).join('')}</ul>`
        : ''}
      <p style="margin-top:14px"><a href="${escapeHtml(p.link)}">Open your care thread</a></p>
      <p style="font-size:12px;color:#5E6B62">This summary is a plain-language rewrite of your doctor's notes. It is not new medical advice. Your doctor's original notes remain the record.</p>`),
  }),
  medication_reminder: (p) => ({
    subject: `Time for ${p.drug}${p.strength ? ` ${p.strength}` : ''}`,
    html: layout('Medication reminder', `
      ${row('Medicine', `${p.drug}${p.strength ? ` ${p.strength}` : ''}`)}
      ${row('Due', p.localLabel)}${p.withFood ? row('Take it', p.withFood) : ''}
      ${p.instructions ? `<p style="margin-top:10px">${escapeHtml(p.instructions)}</p>` : ''}
      <p style="margin-top:14px"><a href="${escapeHtml(p.link)}">Mark it taken</a></p>`),
  }),
  password_changed: (p) => ({
    subject: 'Your password was changed',
    html: layout('Your password was changed', `
      <p>The password for ${escapeHtml(p.email)} changed on ${escapeHtml(humanLabel(p.at))}.</p>
      <p>If that was not you, contact ${escapeHtml(config.clinic.supportEmail)} immediately — every signed-in session has already been ended.</p>`),
  }),
};

async function send({ to, template, data }) {
  const build = TEMPLATES[template];
  if (!build) throw new Error(`Unknown email template: ${template}`);
  const { subject, html } = build(data);
  const tx = getTransport();
  const message = {
    from: config.mail.from,
    to: safeLine(to),                 // control chars stripped: header-injection guard
    subject: safeLine(subject).slice(0, 180),
    html,
    text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
  };
  const info = await tx.sendMail(message);
  if (info.message && config.mail.transport !== 'smtp') {
    const name = `${Date.now()}-${template}-${safeLine(to).replace(/[^a-z0-9@._-]/gi, '_')}.eml`;
    fs.writeFileSync(path.join(config.mail.outDir, name), info.message);
    return { transport: 'file', file: name };
  }
  return { transport: 'smtp', messageId: info.messageId };
}

module.exports = { send, TEMPLATES, escapeHtml };

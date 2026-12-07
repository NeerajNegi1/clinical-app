// Receptionist / doctor screen API. Clinic-scoped: every query filters by the session's clinic_id.
const express = require('express');
const { q } = require('../db');
const config = require('../config');
const booking = require('../booking');
const events = require('../events');
const messages = require('../messages');
const { ah, HttpError, normPhone, cleanName, sign, verify, checkPassword, istDay, rateLimit } = require('../util');

const r = express.Router();
const COOKIE = 'sid';

function readCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}

r.post('/login', rateLimit({ windowMs: 60e3, max: 10 }), ah(async (req, res) => {
  const { rows } = await q(`SELECT * FROM staff WHERE username = $1`, [String(req.body.username || '').toLowerCase()]);
  const s = rows[0];
  if (!s || !checkPassword(String(req.body.password || ''), s.pw_hash)) throw new HttpError(401, 'bad_login', 'Wrong username or password');
  const tok = sign({ t: 'staff', sid: s.id, clinic_id: s.clinic_id, role: s.role, doctor_id: s.doctor_id, exp: Date.now() + 14 * 3600e3 });
  const secure = config.publicUrl.startsWith('https') ? '; Secure' : '';
  res.set('Set-Cookie', `${COOKIE}=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${14 * 3600}${secure}`).json({ ok: true });
}));

r.post('/logout', (req, res) => res.set('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`).json({ ok: true }));

r.use((req, res, next) => {
  const s = verify(readCookie(req, COOKIE));
  if (!s || s.t !== 'staff') return res.status(401).json({ error: 'login_required' });
  req.staff = s;
  next();
});

r.get('/me', ah(async (req, res) => {
  const [c, d] = await Promise.all([
    q(`SELECT id, name, area, phone FROM clinics WHERE id = $1`, [req.staff.clinic_id]),
    q(`SELECT id, name, specialty, slot_minutes, overbook_per_slot, running_late_min, avg_consult_min FROM doctors WHERE clinic_id = $1 ORDER BY id`, [req.staff.clinic_id]),
  ]);
  res.json({ role: req.staff.role, doctor_id: req.staff.doctor_id, clinic: c.rows[0], doctors: d.rows, today: istDay() });
}));

// Whole day for the clinic in one call: slots + appointments. ~4 doctors × 28 slots.
r.get('/board', ah(async (req, res) => {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.day || '') ? req.query.day : istDay();
  const range = [`($2::date::timestamp AT TIME ZONE '${config.tz}')`, `(($2::date + 1)::timestamp AT TIME ZONE '${config.tz}')`];
  const [slots, appts, doctors] = await Promise.all([
    q(`SELECT id, doctor_id, start_at, capacity, booked, status FROM slots
       WHERE clinic_id = $1 AND start_at >= ${range[0]} AND start_at < ${range[1]} ORDER BY start_at`, [req.staff.clinic_id, day]),
    q(`SELECT a.id, a.slot_id, a.doctor_id, a.start_at, a.status, a.source, a.reason, a.cancelled_by,
              a.checked_in_at, a.consult_start, p.name, p.phone,
              EXISTS (SELECT 1 FROM outbox o WHERE o.appointment_id = a.id AND o.status = 'sent') AS messaged
       FROM appointments a JOIN patients p ON p.id = a.patient_id
       WHERE a.clinic_id = $1 AND a.start_at >= ${range[0]} AND a.start_at < ${range[1]} ORDER BY a.start_at, a.id`, [req.staff.clinic_id, day]),
    q(`SELECT id, running_late_min, overbook_per_slot, avg_consult_min FROM doctors WHERE clinic_id = $1`, [req.staff.clinic_id]),
  ]);
  res.set('Cache-Control', 'no-store').json({ day, slots: slots.rows, appointments: appts.rows, doctors: doctors.rows });
}));

async function ownSlot(req, slotId) {
  const { rows } = await q(`SELECT * FROM slots WHERE id = $1 AND clinic_id = $2`, [slotId, req.staff.clinic_id]);
  if (!rows[0]) throw new HttpError(404, 'not_found');
  return rows[0];
}
async function ownAppt(req, id) {
  const { rows } = await q(`SELECT * FROM appointments WHERE id = $1 AND clinic_id = $2`, [id, req.staff.clinic_id]);
  if (!rows[0]) throw new HttpError(404, 'not_found');
  return rows[0];
}

// Phone / walk-in booking: same atomic path as the app; patient gets the same link by SMS/WhatsApp.
r.post('/book', ah(async (req, res) => {
  await ownSlot(req, req.body.slot_id);
  const p = await booking.upsertPatient(normPhone(req.body.phone), cleanName(req.body.name));
  const source = req.body.source === 'walkin' ? 'walkin' : 'phone';
  const reason = req.body.reason ? String(req.body.reason).slice(0, 200) : null;
  const a = await booking.bookSlot({ slotId: req.body.slot_id, patientId: p.id, source, reason });
  res.status(201).json({ id: a.id, link: config.demoMode ? `${config.publicUrl}/a/${a.token}` : undefined });
}));

r.post('/appointments/:id/status', ah(async (req, res) => {
  const a = await booking.setStatus(req.params.id, req.staff.clinic_id, req.body.status);
  res.json({ id: a.id, status: a.status });
}));

r.post('/appointments/:id/cancel', ah(async (req, res) => {
  await ownAppt(req, req.params.id);
  const by = req.body.by === 'clinic' ? 'clinic' : 'patient'; // "patient called to cancel" is the common case
  const a = await booking.cancel(req.params.id, by);
  if (!a) throw new HttpError(409, 'not_cancellable');
  res.json({ ok: true });
}));

r.post('/appointments/:id/resend', ah(async (req, res) => {
  await ownAppt(req, req.params.id);
  const a = await booking.loadAppt(req.params.id);
  await messages.enqueue(null, 'booked', a);
  res.json({ ok: true, ...(config.demoMode ? { link: messages.link(a.token) } : {}) });
}));

// Receptionist taps "+15 min late". Patients due in the next 3h get one delay message (max once each).
r.post('/doctors/:id/delay', ah(async (req, res) => {
  const minutes = Math.max(0, Math.min(180, Number(req.body.minutes) || 0));
  const { rows } = await q(`UPDATE doctors SET running_late_min = $3 WHERE id = $1 AND clinic_id = $2 RETURNING id`, [req.params.id, req.staff.clinic_id, minutes]);
  if (!rows.length) throw new HttpError(404, 'not_found');
  let notified = 0;
  if (minutes >= 20) {
    const { rows: due } = await q(`SELECT a.id FROM appointments a WHERE a.doctor_id = $1 AND a.status IN ('booked','confirmed')
        AND a.start_at BETWEEN now() AND now() + interval '3 hours'
        AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.appointment_id = a.id AND o.kind = 'delay')`, [req.params.id]);
    for (const d of due) {
      const a = await booking.loadAppt(d.id);
      await messages.enqueue(null, 'delay', { ...a, late: minutes, eta: new Date(new Date(a.start_at).getTime() + minutes * 60e3) });
      notified++;
    }
  }
  await events.publish(req.staff.clinic_id, 'delay', { doctor_id: Number(req.params.id) });
  res.json({ ok: true, notified });
}));

r.post('/doctors/:id/block', ah(async (req, res) => {
  const from = new Date(req.body.from), to = new Date(req.body.to);
  if (isNaN(from) || isNaN(to) || to <= from) throw new HttpError(400, 'bad_range');
  res.json(await booking.blockRange(req.staff.clinic_id, req.params.id, from, to));
}));

r.post('/slots/:id/unblock', ah(async (req, res) => {
  await ownSlot(req, req.params.id);
  await q(`UPDATE slots SET status = 'open' WHERE id = $1`, [req.params.id]);
  await events.publish(req.staff.clinic_id, 'unblocked', {});
  res.json({ ok: true });
}));

// Overbooking is the doctor's decision only.
function doctorOnly(req, doctorId) {
  if (req.staff.role !== 'doctor' || String(req.staff.doctor_id) !== String(doctorId))
    throw new HttpError(403, 'doctor_only', 'Only the doctor can change overbooking');
}
r.post('/doctors/:id/overbook', ah(async (req, res) => {
  doctorOnly(req, req.params.id);
  const n = Math.max(0, Math.min(3, Number(req.body.per_slot) || 0));
  await q(`UPDATE doctors SET overbook_per_slot = $2 WHERE id = $1`, [req.params.id, n]);
  const { rowCount } = await q(`UPDATE slots SET capacity = GREATEST(booked, 1 + $2) WHERE doctor_id = $1 AND start_at > now()`, [req.params.id, n]);
  await events.publish(req.staff.clinic_id, 'capacity', { doctor_id: Number(req.params.id) });
  res.json({ ok: true, slots_updated: rowCount });
}));
r.post('/slots/:id/capacity', ah(async (req, res) => {
  const s = await ownSlot(req, req.params.id);
  doctorOnly(req, s.doctor_id);
  const cap = Math.max(1, Math.min(4, Number(req.body.capacity) || 1));
  if (cap < s.booked) throw new HttpError(409, 'below_booked', 'More patients are already booked than that');
  await q(`UPDATE slots SET capacity = $2 WHERE id = $1`, [s.id, cap]);
  await events.publish(req.staff.clinic_id, 'capacity', { doctor_id: s.doctor_id });
  res.json({ ok: true });
}));

r.get('/stats', ah(async (req, res) => {
  const { rows } = await q(`
    SELECT count(*) FILTER (WHERE status = 'no_show')::int AS no_shows,
           count(*) FILTER (WHERE status IN ('done','no_show','checked_in','in_consult'))::int AS attended_or_missed,
           count(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
           count(*) FILTER (WHERE status = 'cancelled' AND cancelled_by = 'clinic')::int AS clinic_cancels,
           round(avg(extract(epoch FROM (consult_start - checked_in_at)) / 60) FILTER (WHERE consult_start IS NOT NULL AND checked_in_at IS NOT NULL))::int AS avg_wait_min,
           (SELECT round(coalesce(sum(o.cost_paise),0)::numeric / greatest(count(DISTINCT o.appointment_id),1), 1)
              FROM outbox o JOIN appointments x ON x.id = o.appointment_id
              WHERE x.clinic_id = $1 AND o.status = 'sent' AND x.start_at > now() - interval '30 days') AS paise_per_appt
    FROM appointments WHERE clinic_id = $1 AND start_at > now() - interval '30 days'`, [req.staff.clinic_id]);
  res.json(rows[0]);
}));

r.get('/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  events.subscribe(req.staff.clinic_id, res);
});

module.exports = r;

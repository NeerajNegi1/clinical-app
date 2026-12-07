// Patient-facing JSON API used by the booking web app (no account needed; phone OTP only to book).
const express = require('express');
const crypto = require('crypto');
const { q } = require('../db');
const config = require('../config');
const booking = require('../booking');
const { ah, HttpError, normPhone, cleanName, sign, verify, rateLimit, istDay, sha256 } = require('../util');

const r = express.Router();

r.get('/clinics', ah(async (req, res) => {
  const term = `%${String(req.query.q || '').trim().slice(0, 40)}%`;
  const { rows } = await q(`SELECT id, name, area FROM clinics WHERE name ILIKE $1 OR area ILIKE $1 ORDER BY name LIMIT 30`, [term]);
  res.set('Cache-Control', 'public, max-age=300').json(rows);
}));

r.get('/clinics/:id/doctors', ah(async (req, res) => {
  const { rows } = await q(`SELECT id, name, specialty FROM doctors WHERE clinic_id = $1 ORDER BY name`, [req.params.id]);
  res.set('Cache-Control', 'public, max-age=300').json(rows);
}));

// Hot path at the morning peak. Index-only range scan on (doctor_id, start_at), ~40 rows.
// Short CDN micro-cache absorbs refresh storms; the booking itself is always checked atomically.
r.get('/doctors/:id/slots', ah(async (req, res) => {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.day || '') ? req.query.day : istDay();
  const { rows } = await q(`
    SELECT id, start_at, capacity - booked AS left FROM slots
    WHERE doctor_id = $1 AND status = 'open' AND booked < capacity AND start_at > now()
      AND start_at >= ($2::date::timestamp AT TIME ZONE '${config.tz}')
      AND start_at <  (($2::date + 1)::timestamp AT TIME ZONE '${config.tz}')
    ORDER BY start_at`, [req.params.id, day]);
  res.set('Cache-Control', 'public, max-age=3, stale-while-revalidate=10').json(rows);
}));

const otpLimiter = rateLimit({ windowMs: 10 * 60e3, max: 5, key: (req) => 'otp:' + String(req.body?.phone || req.ip) });

r.post('/otp/send', otpLimiter, ah(async (req, res) => {
  const phone = normPhone(req.body.phone);
  const code = String(crypto.randomInt(1000, 10000));
  await q(`INSERT INTO otp (phone, code_hash, expires_at, tries) VALUES ($1, $2, now() + interval '10 minutes', 0)
           ON CONFLICT (phone) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, tries = 0`,
    [phone, sha256(phone + ':' + code).toString('hex')]);
  // Production: send via SMS provider (OTP route, ~₹0.15). Demo: return it so reviewers can test.
  res.json({ sent: true, ...(config.demoMode ? { demo_code: code } : {}) });
}));

r.post('/otp/verify', ah(async (req, res) => {
  const phone = normPhone(req.body.phone);
  const { rows } = await q(`UPDATE otp SET tries = tries + 1 WHERE phone = $1 AND expires_at > now() RETURNING code_hash, tries`, [phone]);
  const row = rows[0];
  if (!row || row.tries > 5 || row.code_hash !== sha256(phone + ':' + String(req.body.code || '')).toString('hex'))
    throw new HttpError(400, 'bad_code', 'That code is not right. Try again.');
  await q(`DELETE FROM otp WHERE phone = $1`, [phone]);
  res.json({ verify: sign({ t: 'phone', phone, exp: Date.now() + 30 * 60e3 }) });
}));

r.post('/book', ah(async (req, res) => {
  const v = verify(req.body.verify);
  if (!v || v.t !== 'phone') throw new HttpError(401, 'verify_required', 'Please verify your phone number again');
  const name = cleanName(req.body.name);
  const slotId = Number(req.body.slot_id);
  if (!Number.isInteger(slotId)) throw new HttpError(400, 'bad_slot');
  const p = await booking.upsertPatient(v.phone, name);
  const a = await booking.bookSlot({ slotId, patientId: p.id, source: 'web', notify: req.body.notify !== false });
  res.status(201).json({
    appointment_id: a.id, start_at: a.start_at, doctor: a.doctor_name, clinic: a.clinic_name,
    link: `${config.publicUrl}/a/${a.token}`,
  });
}));

module.exports = r;

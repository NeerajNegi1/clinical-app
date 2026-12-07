// WhatsApp / SMS replies: "1" confirms, "2" cancels the patient's next visit.
// Works for feature phones and patients who never open a link.
const express = require('express');
const { q } = require('../db');
const config = require('../config');
const booking = require('../booking');
const { ah, normPhone } = require('../util');

const r = express.Router();
r.post('/inbound', ah(async (req, res) => {
  if (req.get('x-inbound-secret') !== config.inboundSecret) return res.status(401).end();
  const phone = normPhone(req.body.from);
  const text = String(req.body.text || '').trim().toLowerCase();
  const intent = /^(1|yes|y|confirm|haan|ha)$/.test(text) ? 'confirm' : /^(2|no|cancel|nahi)$/.test(text) ? 'cancel' : null;
  if (!intent) return res.json({ handled: false });
  const { rows } = await q(`SELECT a.id FROM appointments a JOIN patients p ON p.id = a.patient_id
    WHERE p.phone = $1 AND a.status IN ('booked','confirmed') AND a.start_at > now() ORDER BY a.start_at LIMIT 1`, [phone]);
  if (!rows[0]) return res.json({ handled: false });
  if (intent === 'confirm') await booking.confirm(rows[0].id); else await booking.cancel(rows[0].id, 'patient');
  res.json({ handled: true, intent, appointment_id: rows[0].id });
}));
module.exports = r;

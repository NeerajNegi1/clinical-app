// The patient link: /a/<token>. Server-rendered, ~4 KB, works with JavaScript off,
// no login, no install. Shows only what the patient needs; never the visit reason or specialty.
const express = require('express');
const { q } = require('../db');
const config = require('../config');
const booking = require('../booking');
const { ah, sha256, esc, fmtTime, fmtDate, firstName, verify, istDay, rateLimit } = require('../util');

const r = express.Router();
r.use(rateLimit({ windowMs: 60e3, max: 60 }));
r.use(express.urlencoded({ extended: false, limit: '2kb' }));
r.use((req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
  next();
});

const page = (title, body, { refresh } = {}) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}
<title>${esc(title)}</title><link rel="stylesheet" href="/link.css"></head><body><main>${body}</main></body></html>`;

async function findByToken(token) {
  if (!/^[A-Za-z0-9_-]{22}$/.test(token)) return null;
  const { rows } = await q(`SELECT id FROM appointments WHERE link_hash = $1`, [sha256(token)]);
  if (!rows[0]) return null;
  const a = await booking.loadAppt(rows[0].id);
  // Links stop working 2 days after the visit.
  if (new Date(a.start_at).getTime() < Date.now() - 2 * 86400e3) return { expired: true };
  return a;
}

const STATUS = {
  booked: ['Booked', 'Please confirm you are coming'], confirmed: ['Confirmed', 'See you there'],
  checked_in: ['Checked in', 'Please wait to be called'], in_consult: ['With the doctor', ''],
  done: ['Visit complete', 'Thank you'], no_show: ['Missed', 'Call the clinic to book again'],
  cancelled: ['Cancelled', ''],
};

async function nextSlots(doctorId, limit = 8) {
  const { rows } = await q(`SELECT id, start_at FROM slots WHERE doctor_id = $1 AND status = 'open' AND booked < capacity
    AND start_at > now() + interval '30 minutes' ORDER BY start_at LIMIT $2`, [doctorId, limit]);
  return rows;
}

function slotButtons(token, slots) {
  if (!slots.length) return '<p class="muted">No free times this week. Please call the clinic.</p>';
  let lastDay = '';
  return `<form method="post" action="/a/${token}/reschedule" class="slots">` + slots.map((s) => {
    const d = fmtDate(s.start_at);
    const head = d !== lastDay ? `<div class="day">${esc(d)}</div>` : '';
    lastDay = d;
    return `${head}<button name="slot_id" value="${s.id}">${esc(fmtTime(s.start_at))}</button>`;
  }).join('') + '</form>';
}

r.get('/a/:token', ah(async (req, res) => {
  const a = await findByToken(req.params.token);
  if (!a) return res.status(404).send(page('Not found', '<h1>Link not found</h1><p>Please check the message or call your clinic.</p>'));
  if (a.expired) return res.status(410).send(page('Expired', '<h1>This link has expired</h1><p>Book again from the clinic or the app.</p>'));
  if (a.rebooked_to) {
    const n = await booking.loadAppt(a.rebooked_to);
    return res.redirect(303, `/a/${n.token}${req.query.m ? `?m=${encodeURIComponent(req.query.m)}` : ''}`);
  }
  const t = req.params.token;
  const today = istDay(a.start_at) === istDay();
  const [label, sub] = STATUS[a.status];
  const flash = { confirmed: 'Thanks, you are confirmed.', cancelled: 'Your visit is cancelled. The slot has been released.', moved: 'Your visit time has been changed.', waitlisted: 'Done. We will message you if an earlier time opens.', taken: 'Sorry, that time was just taken. Pick another.' }[req.query.m] || '';

  let live = '';
  if (today && ['booked', 'confirmed', 'checked_in'].includes(a.status)) {
    const e = await booking.eta(a);
    live = `<section class="live"><div class="big">${esc(fmtTime(e.eta))}</div>
      <div>Expected time to see the doctor${e.late ? ` · doctor running ~${e.late} min late` : ' · on time'}</div>
      <div class="muted">${e.ahead} patient${e.ahead === 1 ? '' : 's'} before you · updates every minute</div></section>`;
  }

  let actions = '';
  if (['booked', 'confirmed'].includes(a.status)) {
    actions = `<div class="row">
      ${a.status === 'booked' ? `<form method="post" action="/a/${t}/confirm"><button class="primary">Yes, I'm coming</button></form>` : ''}
      <form method="post" action="/a/${t}/cancel"><button class="danger">Cancel visit</button></form></div>
      <details><summary>Change time</summary>${slotButtons(t, await nextSlots(a.doctor_id))}</details>
      ${today ? `<form method="post" action="/a/${t}/waitlist"><button class="link">Tell me if an earlier time opens today</button></form>` : ''}`;
  } else if (a.status === 'cancelled' && a.cancelled_by === 'clinic') {
    actions = `<p><b>Sorry — the clinic had to cancel.</b> Pick a new time with ${esc(a.doctor_name)} in one tap:</p>${slotButtons(t, await nextSlots(a.doctor_id))}`;
  }

  const maps = `https://maps.google.com/?q=${encodeURIComponent(a.clinic_name + ' ' + a.clinic_area)}`;
  res.send(page('Your visit', `
    ${flash ? `<p class="flash">${esc(flash)}</p>` : ''}
    <p class="muted">Hi ${esc(firstName(a.patient_name))},</p>
    <h1>${esc(fmtDate(a.start_at))}, ${esc(fmtTime(a.start_at))}</h1>
    <p>${esc(a.doctor_name)}<br>${esc(a.clinic_name)}, ${esc(a.clinic_area)}</p>
    <p class="status s-${a.status}">${label}${sub ? ` · <span>${sub}</span>` : ''}</p>
    ${live}${actions}
    <div class="row foot"><a href="tel:${esc(a.clinic_phone)}">Call clinic</a><a href="${maps}" rel="noreferrer">Directions</a></div>
  `, { refresh: live ? 60 : 0 }));
}));

const act = (fn) => ah(async (req, res) => {
  const a = await findByToken(req.params.token);
  if (!a || a.expired) return res.redirect(303, `/a/${req.params.token}`);
  const m = await fn(a, req).catch((e) => { if (e.status === 409) return 'taken'; throw e; });
  res.redirect(303, `/a/${req.params.token}?m=${m}`); // moved visits forward via rebooked_to
});

r.post('/a/:token/confirm', act(async (a) => { await booking.confirm(a.id); return 'confirmed'; }));
r.post('/a/:token/cancel', act(async (a) => { await booking.cancel(a.id, 'patient'); return 'cancelled'; }));
r.post('/a/:token/reschedule', act(async (a, req) => {
  await booking.reschedule(a.id, Number(req.body.slot_id));
  return 'moved';
}));
r.post('/a/:token/waitlist', act(async (a) => {
  await q(`INSERT INTO waitlist (doctor_id, patient_id, day) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [a.doctor_id, a.patient_id, istDay(a.start_at)]);
  return 'waitlisted';
}));

// Waitlist offer link: /o/<signed {slot, patient}>. First tap wins via the same atomic booking.
r.get('/o/:offer', ah(async (req, res) => {
  const o = verify(req.params.offer);
  if (!o || o.t !== 'offer') return res.status(410).send(page('Expired', '<h1>This offer has expired</h1>'));
  const { rows } = await q(`SELECT s.start_at, s.booked < s.capacity AND s.status = 'open' AS free, d.name AS doctor, c.name AS clinic
    FROM slots s JOIN doctors d ON d.id = s.doctor_id JOIN clinics c ON c.id = s.clinic_id WHERE s.id = $1`, [o.slot]);
  const s = rows[0];
  if (!s?.free) return res.send(page('Taken', `<h1>Someone just took this time</h1><p class="muted">We'll message you if another one opens.</p>`));
  res.send(page('Earlier time', `<h1>${esc(fmtDate(s.start_at))}, ${esc(fmtTime(s.start_at))}</h1><p>${esc(s.doctor)}<br>${esc(s.clinic)}</p>
    <form method="post"><button class="primary">Take this time</button></form><p class="muted">Your later visit that day (if any) will be released.</p>`));
}));
r.post('/o/:offer', ah(async (req, res) => {
  const o = verify(req.params.offer);
  if (!o || o.t !== 'offer') return res.status(410).send(page('Expired', '<h1>This offer has expired</h1>'));
  try {
    const a = await booking.claimOffer(o.slot, o.patient);
    res.redirect(303, `/a/${a.token}?m=moved`);
  } catch (e) {
    if (e.status === 409) return res.send(page('Taken', `<h1>Someone just took this time</h1>`));
    throw e;
  }
}));

module.exports = r;

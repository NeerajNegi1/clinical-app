// Load demonstration: N people try to take the same freed slot at the same instant.
// Fires N real HTTP requests at this server's own POST /api/book (full stack: HTTP -> pool -> Postgres).
const express = require('express');
const http = require('http');
const { q } = require('../db');
const config = require('../config');
const booking = require('../booking');
const { ah, sign, HttpError } = require('../util');

const r = express.Router();
let busy = false;

function post(port, path, body, agent) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const t0 = process.hrtime.bigint();
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', agent,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let buf = ''; res.on('data', (c) => (buf += c));
      res.on('end', () => resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - t0) / 1e6, body: buf }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.end(data);
  });
}

async function race(n, port, capacity = 1) {
  // 1. Pick a future slot for doctor 1, have someone book it and then cancel -> a freed slot.
  const { rows: [slot] } = await q(`SELECT s.id FROM slots s JOIN doctors d ON d.id = s.doctor_id
    WHERE d.clinic_id = (SELECT max(id) FROM clinics) AND s.status = 'open' AND s.booked = 0 AND s.capacity = 1 AND s.start_at > now() + interval '2 hours'
    ORDER BY s.start_at LIMIT 1`);
  if (!slot) throw new HttpError(409, 'no_slot', 'No free slot available for the demo');
  const first = await booking.upsertPatient('9000000000', 'Demo Original');
  const orig = await booking.bookSlot({ slotId: slot.id, patientId: first.id, source: 'web', notify: false });
  await booking.cancel(orig.id, 'patient', { offerToWaitlist: false });
  // Optional: simulate a doctor who chose to overbook this slot (capacity 2 or 3).
  if (capacity > 1) await q(`UPDATE slots SET capacity = $2 WHERE id = $1`, [slot.id, capacity]);

  // 2. N distinct verified patients.
  const phones = Array.from({ length: n }, (_, i) => String(9100000000 + i));
  await q(`INSERT INTO patients (phone, name) SELECT p, 'Racer ' || right(p, 3) FROM unnest($1::text[]) p ON CONFLICT DO NOTHING`, [phones]);
  const tokens = phones.map((phone) => sign({ t: 'phone', phone, exp: Date.now() + 5 * 60e3 }));

  // 3. Open N sockets first, then release all requests on the same tick.
  const agent = new http.Agent({ keepAlive: true, maxSockets: n });
  await Promise.all(tokens.map(() => post(port, '/healthz', {}, agent)));
  const t0 = Date.now();
  const results = await Promise.all(tokens.map((verify, i) =>
    post(port, '/api/book', { slot_id: slot.id, name: `Racer ${i}`, verify, notify: false }, agent)));
  const wallMs = Date.now() - t0;
  agent.destroy();

  // 4. Verify from the database, not just from HTTP codes.
  const { rows: [db] } = await q(`SELECT s.booked, s.capacity,
      (SELECT count(*)::int FROM appointments a WHERE a.slot_id = s.id AND a.status <> 'cancelled') AS live_appointments
    FROM slots s WHERE s.id = $1`, [slot.id]);
  const by = {};
  for (const x of results) by[x.status] = (by[x.status] || 0) + 1;
  const winner = results.findIndex((x) => x.status === 201);
  const lat = results.map((x) => x.ms).sort((a, b) => a - b);

  // Clean up so the demo can be re-run.
  const { rows: ws } = await q(`SELECT id FROM appointments WHERE slot_id = $1 AND status <> 'cancelled'`, [slot.id]);
  for (const w of ws) await booking.cancel(w.id, 'clinic', { offerToWaitlist: false });
  await q(`UPDATE slots SET capacity = 1 WHERE id = $1`, [slot.id]);

  return {
    attempts: n, slot_id: slot.id, capacity, status_counts: by, winners: by[201] || 0,
    winner_index: winner, db_after: db, wall_ms: wallMs,
    latency_ms: { p50: lat[Math.floor(n * 0.5)], p95: lat[Math.floor(n * 0.95)], max: lat[n - 1] },
    pass: (by[201] || 0) === capacity && db.booked === capacity && db.live_appointments === capacity,
  };
}

r.post('/race', ah(async (req, res) => {
  if (!config.demoMode) return res.status(404).end();
  if (busy) throw new HttpError(429, 'busy', 'A race is already running');
  busy = true;
  try {
    const n = Math.max(2, Math.min(500, Number(req.body?.n) || 200));
    const cap = Math.max(1, Math.min(3, Number(req.body?.capacity) || 1));
    res.json(await race(n, req.socket.localPort, cap));
  } finally { busy = false; }
}));

module.exports = { router: r, race };

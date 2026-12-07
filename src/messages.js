// Patient messaging via a transactional outbox.
// Budget: booked (1) + reminder_24h (only if booked >26h ahead) + reminder_2h (1) + rare delay/offer
// = 2–3 messages × ₹0.14 ≈ ₹0.30–0.45 per appointment. Hard cap enforced per appointment (₹1).
const config = require('./config');
const { q } = require('./db');
const { fmtTime, fmtDate, firstName } = require('./util');

const link = (token) => `${config.publicUrl}/a/${token}`;

// Bodies intentionally contain nothing about the visit reason or specialty.
const templates = {
  booked: (a) => `Hi ${firstName(a.patient_name)}, your visit with ${a.doctor_name} at ${a.clinic_name} is on ${fmtDate(a.start_at)}, ${fmtTime(a.start_at)}. Confirm or cancel: ${link(a.token)}`,
  reminder_24h: (a) => `Reminder: ${a.doctor_name}, ${fmtDate(a.start_at)} ${fmtTime(a.start_at)}. Reply 1 to confirm, 2 to cancel, or tap ${link(a.token)}`,
  reminder_2h: (a) => `See you at ${fmtTime(a.start_at)} at ${a.clinic_name}. Live wait time & directions: ${link(a.token)}. Can't come? Reply 2 so someone else can take the slot.`,
  delay: (a) => `${a.doctor_name} is running about ${a.late} min late today. Expected time for you: ${fmtTime(a.eta)}. Live updates: ${link(a.token)}`,
  clinic_cancel: (a) => `Sorry, ${a.doctor_name} is unavailable on ${fmtDate(a.start_at)}. Your visit is cancelled. Pick a new time in one tap: ${link(a.token)}`,
  slot_offer: (a) => `An earlier slot opened with ${a.doctor_name}: ${fmtDate(a.start_at)} ${fmtTime(a.start_at)}. First to tap gets it: ${a.url}`,
};

// Called inside the booking transaction.
async function enqueueForBooking(client, a) {
  const start = new Date(a.start_at).getTime();
  const now = Date.now();
  const rows = [['booked', new Date(now)]];
  if (start - now > 26 * 3600e3) rows.push(['reminder_24h', new Date(start - 24 * 3600e3)]);
  if (start - now > 3 * 3600e3) rows.push(['reminder_2h', new Date(start - 2 * 3600e3)]);
  for (const [kind, sendAt] of rows) {
    await client.query(
      `INSERT INTO outbox (appointment_id, patient_id, kind, body, send_at) VALUES ($1,$2,$3,$4,$5)`,
      [a.id, a.patient_id, kind, templates[kind](a), sendAt]);
  }
}

async function enqueue(client, kind, a, sendAt = new Date()) {
  await (client || { query: q }).query(
    `INSERT INTO outbox (appointment_id, patient_id, kind, body, send_at) VALUES ($1,$2,$3,$4,$5)`,
    [a.id || null, a.patient_id, kind, templates[kind](a), sendAt]);
}

// Provider adapter. Swap for Gupshup / MSG91 / Meta Cloud API in production.
const provider = {
  async send({ channel, phone, body }) {
    if (process.env.LOG_MESSAGES !== 'false') console.log(`[msg:${channel}] -> ${phone.slice(0, 2)}xxxxxx${phone.slice(-2)}: ${body}`);
    return { ok: true };
  },
};

let running = false;
async function workOnce() {
  if (running) return 0;
  running = true;
  try {
    const { rows } = await q(`
      WITH due AS (
        SELECT o.id FROM outbox o WHERE o.status = 'pending' AND o.send_at <= now()
        ORDER BY o.send_at LIMIT 200 FOR UPDATE SKIP LOCKED
      )
      UPDATE outbox o SET attempts = attempts + 1 FROM due WHERE o.id = due.id
      RETURNING o.id, o.appointment_id, o.kind, o.channel, o.body,
        (SELECT phone FROM patients p WHERE p.id = o.patient_id) AS phone,
        (SELECT status FROM appointments a WHERE a.id = o.appointment_id) AS appt_status,
        (SELECT coalesce(sum(cost_paise),0) FROM outbox x WHERE x.appointment_id = o.appointment_id AND x.status='sent') AS spent`);
    for (const m of rows) {
      const reminder = m.kind.startsWith('reminder');
      if (reminder && !['booked', 'confirmed'].includes(m.appt_status)) {
        await q(`UPDATE outbox SET status='skipped' WHERE id=$1`, [m.id]); continue;
      }
      // Reminders already confirmed don't need the "reply 1" nudge; skip 24h if confirmed.
      if (m.kind === 'reminder_24h' && m.appt_status === 'confirmed') {
        await q(`UPDATE outbox SET status='skipped' WHERE id=$1`, [m.id]); continue;
      }
      const cost = config.cost[m.channel];
      if (m.appointment_id && Number(m.spent) + cost > config.costCapPaisePerAppt) {
        await q(`UPDATE outbox SET status='skipped' WHERE id=$1`, [m.id]); continue;
      }
      try {
        await provider.send({ channel: m.channel, phone: m.phone, body: m.body });
        await q(`UPDATE outbox SET status='sent', sent_at=now(), cost_paise=$2 WHERE id=$1`, [m.id, cost]);
      } catch (e) {
        await q(`UPDATE outbox SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
                   channel = 'sms', send_at = now() + interval '1 minute' WHERE id=$1`, [m.id]);
      }
    }
    return rows.length;
  } finally { running = false; }
}

function startWorker() {
  const tick = () => workOnce().catch((e) => console.error('[outbox]', e.message)).finally(() => setTimeout(tick, 2000));
  tick();
}

module.exports = { templates, enqueueForBooking, enqueue, startWorker, workOnce, link };

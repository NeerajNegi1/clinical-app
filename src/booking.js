// Booking core. Every path that takes or frees a slot goes through here:
// patient web booking, receptionist phone booking, waitlist claims, reschedules.
const { q, tx } = require('./db');
const events = require('./events');
const messages = require('./messages');
const { HttpError, newLinkToken, tokenFromSalt, sign } = require('./util');
const config = require('./config');

async function upsertPatient(phone, name, client) {
  const { rows } = await (client || { query: q }).query(
    `INSERT INTO patients (phone, name) VALUES ($1, $2)
     ON CONFLICT (phone) DO UPDATE SET name = CASE WHEN patients.name = '' THEN EXCLUDED.name ELSE patients.name END
     RETURNING id, name, phone`, [phone, name]);
  return rows[0];
}

// Full row needed for message templates.
async function loadAppt(id, client) {
  const { rows } = await (client || { query: q }).query(`
    SELECT a.*, p.name AS patient_name, p.phone, d.name AS doctor_name, d.running_late_min,
           c.name AS clinic_name, c.area AS clinic_area, c.phone AS clinic_phone
    FROM appointments a JOIN patients p ON p.id = a.patient_id
    JOIN doctors d ON d.id = a.doctor_id JOIN clinics c ON c.id = a.clinic_id
    WHERE a.id = $1`, [id]);
  const a = rows[0];
  if (a) a.token = tokenFromSalt(a.link_salt);
  return a;
}

/**
 * Take one place in a slot. Atomic and safe under any concurrency:
 * the conditional UPDATE locks the slot row; competing transactions wait, then re-check
 * `booked < capacity` against the committed value and match zero rows.
 * capacity = 1 unless the doctor has opted into overbooking.
 */
async function bookSlot({ slotId, patientId, source, reason = null, client: outer = null, notify = true }) {
  const run = async (c) => {
    const { token, salt, hash } = newLinkToken();
    let rows;
    try {
      ({ rows } = await c.query(`
        WITH s AS (
          UPDATE slots SET booked = booked + 1
          WHERE id = $1 AND status = 'open' AND booked < capacity AND start_at > now() - interval '15 minutes'
          RETURNING id, doctor_id, clinic_id, start_at
        )
        INSERT INTO appointments (slot_id, doctor_id, clinic_id, patient_id, start_at, source, reason, link_salt, link_hash)
        SELECT s.id, s.doctor_id, s.clinic_id, $2, s.start_at, $3, $4, $5, $6 FROM s
        RETURNING id`, [slotId, patientId, source, reason, salt, hash]));
    } catch (e) {
      if (e.code === '23505') throw new HttpError(409, 'already_booked', 'You already have this slot');
      throw e;
    }
    if (!rows.length) throw new HttpError(409, 'slot_taken', 'Sorry, that slot was just taken. Please pick another.');
    const a = await loadAppt(rows[0].id, c);
    a.token = token;
    if (notify) await messages.enqueueForBooking(c, a);
    await events.publish(a.clinic_id, 'booked', { appointment_id: a.id, doctor_id: a.doctor_id }, c);
    return a;
  };
  return outer ? run(outer) : tx(run);
}

async function cancel(apptId, by, { client: outer = null, offerToWaitlist = true } = {}) {
  const run = async (c) => {
    const { rows } = await c.query(`
      UPDATE appointments SET status = 'cancelled', cancelled_by = $2, updated_at = now()
      WHERE id = $1 AND status IN ('booked','confirmed','checked_in') RETURNING id, slot_id, clinic_id, doctor_id, start_at`, [apptId, by]);
    if (!rows.length) return null;
    const a = rows[0];
    await c.query(`UPDATE slots SET booked = booked - 1 WHERE id = $1`, [a.slot_id]);
    await c.query(`UPDATE outbox SET status = 'skipped' WHERE appointment_id = $1 AND status = 'pending'`, [apptId]);
    await events.publish(a.clinic_id, 'cancelled', { appointment_id: a.id, doctor_id: a.doctor_id }, c);
    if (offerToWaitlist && by === 'patient' && new Date(a.start_at) > new Date()) await offerFreedSlot(c, a.slot_id);
    return a;
  };
  return outer ? run(outer) : tx(run);
}

// A slot freed up: tell up to 10 waitlisted patients for that doctor+day. First tap wins (bookSlot).
async function offerFreedSlot(c, slotId) {
  const { rows } = await c.query(`
    SELECT w.id, w.patient_id, s.id AS slot_id, s.start_at, d.name AS doctor_name, cl.name AS clinic_name
    FROM slots s JOIN doctors d ON d.id = s.doctor_id JOIN clinics cl ON cl.id = s.clinic_id
    JOIN waitlist w ON w.doctor_id = s.doctor_id AND w.day = (s.start_at AT TIME ZONE '${config.tz}')::date AND w.status IN ('waiting','offered')
    WHERE s.id = $1 AND s.booked < s.capacity AND s.status = 'open'
    ORDER BY w.created_at LIMIT 10`, [slotId]);
  for (const w of rows) {
    const offer = sign({ t: 'offer', slot: w.slot_id, patient: w.patient_id, exp: new Date(w.start_at).getTime() });
    await messages.enqueue(c, 'slot_offer', { ...w, id: null, url: `${config.publicUrl}/o/${offer}` });
    await c.query(`UPDATE waitlist SET status = 'offered' WHERE id = $1`, [w.id]);
  }
}

// Claim an offered slot: moves the patient's later appointment with that doctor, or books fresh.
async function claimOffer(slotId, patientId) {
  return tx(async (c) => {
    const { rows: ex } = await c.query(`
      SELECT a.id FROM appointments a JOIN slots s ON s.id = $1
      WHERE a.patient_id = $2 AND a.doctor_id = s.doctor_id AND a.status IN ('booked','confirmed')
        AND (a.start_at AT TIME ZONE '${config.tz}')::date = (s.start_at AT TIME ZONE '${config.tz}')::date
        AND a.start_at > s.start_at LIMIT 1`, [slotId, patientId]);
    const a = await bookSlot({ slotId, patientId, source: 'waitlist', client: c });
    // mark fulfilled first so the slot we release below isn't offered back to this patient
    await c.query(`UPDATE waitlist SET status = 'fulfilled' WHERE patient_id = $1 AND doctor_id = $2`, [patientId, a.doctor_id]);
    if (ex.length) {
      await cancel(ex[0].id, 'patient', { client: c, offerToWaitlist: true });
      await c.query(`UPDATE appointments SET rebooked_to = $2 WHERE id = $1`, [ex[0].id, a.id]);
    }
    return a;
  });
}

async function reschedule(apptId, newSlotId) {
  return tx(async (c) => {
    const old = (await c.query(`SELECT * FROM appointments WHERE id = $1 FOR UPDATE`, [apptId])).rows[0];
    if (!old) throw new HttpError(404, 'not_found');
    const slot = (await c.query(`SELECT doctor_id FROM slots WHERE id = $1`, [newSlotId])).rows[0];
    if (!slot || String(slot.doctor_id) !== String(old.doctor_id)) throw new HttpError(400, 'bad_slot', 'Pick a slot with the same doctor');
    if (['booked', 'confirmed'].includes(old.status)) await cancel(apptId, 'patient', { client: c });
    else if (!(old.status === 'cancelled' && old.cancelled_by === 'clinic')) throw new HttpError(409, 'not_reschedulable', 'This visit can no longer be changed');
    if (old.rebooked_to) throw new HttpError(409, 'already_moved', 'This visit was already moved');
    const a = await bookSlot({ slotId: newSlotId, patientId: old.patient_id, source: old.source, reason: old.reason, client: c });
    await c.query(`UPDATE appointments SET rebooked_to = $2 WHERE id = $1`, [apptId, a.id]);
    return a;
  });
}

async function confirm(apptId) {
  const { rows } = await q(`UPDATE appointments SET status = 'confirmed', updated_at = now()
    WHERE id = $1 AND status = 'booked' RETURNING id, clinic_id, doctor_id`, [apptId]);
  if (rows[0]) await events.publish(rows[0].clinic_id, 'confirmed', { appointment_id: apptId, doctor_id: rows[0].doctor_id });
  return rows[0];
}

const TRANSITIONS = {
  checked_in: ['booked', 'confirmed', 'no_show'],
  in_consult: ['checked_in', 'booked', 'confirmed'],
  done: ['in_consult', 'checked_in'],
  no_show: ['booked', 'confirmed'],
  booked: ['no_show', 'checked_in'], // undo
};

async function setStatus(apptId, clinicId, status) {
  if (!TRANSITIONS[status]) throw new HttpError(400, 'bad_status');
  return tx(async (c) => {
    const ts = { checked_in: ', checked_in_at = now()', in_consult: ', consult_start = now()', done: ', consult_end = now()' }[status] || '';
    const { rows } = await c.query(`UPDATE appointments SET status = $3, updated_at = now() ${ts}
      WHERE id = $1 AND clinic_id = $2 AND status = ANY($4) RETURNING *`, [apptId, clinicId, status, TRANSITIONS[status]]);
    if (!rows.length) throw new HttpError(409, 'bad_transition', 'That change is not allowed from the current status');
    const a = rows[0];
    if (status === 'done' && a.consult_start) {
      // EMA of consult duration feeds the patient ETA.
      await c.query(`UPDATE doctors SET avg_consult_min = round((avg_consult_min * 0.8 + 0.2 *
        LEAST(60, GREATEST(2, extract(epoch FROM (now() - $2::timestamptz)) / 60)))::numeric, 1) WHERE id = $1`, [a.doctor_id, a.consult_start]);
    }
    await events.publish(clinicId, 'status', { appointment_id: a.id, doctor_id: a.doctor_id, status }, c);
    return a;
  });
}

// How late is the doctor right now? Max of manual setting and observed lateness of the latest consult.
async function doctorDelay(doctorId) {
  const { rows } = await q(`
    SELECT d.running_late_min, d.avg_consult_min,
      (SELECT GREATEST(0, extract(epoch FROM (a.consult_start - a.start_at)) / 60)::int
         FROM appointments a WHERE a.doctor_id = d.id AND a.consult_start > now() - interval '12 hours'
         ORDER BY a.consult_start DESC LIMIT 1) AS observed
    FROM doctors d WHERE d.id = $1`, [doctorId]);
  const r = rows[0] || {};
  return Math.max(r.running_late_min || 0, r.observed || 0);
}

async function eta(a) {
  const late = await doctorDelay(a.doctor_id);
  const { rows } = await q(`SELECT count(*)::int AS ahead FROM appointments
    WHERE doctor_id = $1 AND start_at < $2 AND start_at > $2::timestamptz - interval '6 hours'
      AND status IN ('booked','confirmed','checked_in')`, [a.doctor_id, a.start_at]);
  const t = Math.max(new Date(a.start_at).getTime() + late * 60e3, Date.now());
  return { late, eta: new Date(t), ahead: rows[0].ahead };
}

// Doctor leave / blocked time. Open slots are blocked; booked patients are cancelled by the clinic
// and get a one-tap reschedule link (their existing link turns into a rebooking page).
async function blockRange(clinicId, doctorId, from, to) {
  return tx(async (c) => {
    await c.query(`UPDATE slots SET status = 'blocked' WHERE doctor_id = $1 AND clinic_id = $2 AND start_at >= $3 AND start_at < $4`,
      [doctorId, clinicId, from, to]);
    const { rows } = await c.query(`SELECT id FROM appointments WHERE doctor_id = $1 AND clinic_id = $2
      AND start_at >= $3 AND start_at < $4 AND status IN ('booked','confirmed')`, [doctorId, clinicId, from, to]);
    for (const r of rows) {
      await cancel(r.id, 'clinic', { client: c, offerToWaitlist: false });
      await messages.enqueue(c, 'clinic_cancel', await loadAppt(r.id, c));
    }
    await events.publish(clinicId, 'blocked', { doctor_id: doctorId }, c);
    return { affected: rows.length };
  });
}

// Rolling slot generation: sessions 09:00–13:00 and 17:00–20:00 IST. Idempotent.
async function generateSlots(days = 7) {
  const { rowCount } = await q(`
    INSERT INTO slots (doctor_id, clinic_id, start_at, capacity)
    SELECT d.id, d.clinic_id, ts AT TIME ZONE '${config.tz}', 1 + d.overbook_per_slot
    FROM doctors d
    CROSS JOIN generate_series((now() AT TIME ZONE '${config.tz}')::date, (now() AT TIME ZONE '${config.tz}')::date + $1::int, interval '1 day') AS day
    CROSS JOIN LATERAL (
      SELECT generate_series(day + time '09:00', day + time '12:59', make_interval(mins => d.slot_minutes)) AS ts
      UNION ALL
      SELECT generate_series(day + time '17:00', day + time '19:59', make_interval(mins => d.slot_minutes))
    ) t
    ON CONFLICT (doctor_id, start_at) DO NOTHING`, [days]);
  return rowCount;
}

module.exports = { upsertPatient, loadAppt, bookSlot, cancel, claimOffer, reschedule, confirm, setStatus, eta, doctorDelay, blockRange, generateSlots, offerFreedSlot };

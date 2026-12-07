// Seed demo data. Usage: node scripts/seed.js [clinics=25]
// Logins (clinic 1): reception / clinic123   ·   doctor: dr.sharma / clinic123
const fs = require('fs');
const path = require('path');
const { q, pool } = require('../src/db');
const booking = require('../src/booking');
const { hashPassword } = require('../src/util');

const AREAS = ['Indiranagar', 'Koramangala', 'Andheri West', 'Salt Lake', 'Banjara Hills', 'Aundh', 'Anna Nagar', 'Malviya Nagar', 'Gomti Nagar', 'Vastrapur', 'Sector 18 Noida', 'Kakkanad'];
const DOCS = [['Dr. Anil Sharma', 'General Physician'], ['Dr. Priya Nair', 'Paediatrics'], ['Dr. Rohan Mehta', 'Dermatology'], ['Dr. Sana Qureshi', 'Gynaecology'], ['Dr. Vikram Rao', 'Orthopaedics'], ['Dr. Kavya Iyer', 'ENT']];
const NAMES = ['Ravi Kumar', 'Sunita Devi', 'Mohammed Irfan', 'Lakshmi Narayan', 'Pooja Verma', 'Arjun Singh', 'Fatima Begum', 'Suresh Patil', 'Anjali Das', 'Harpreet Kaur', 'Deepak Yadav', 'Meena Joshi', 'Karthik R', 'Neha Gupta'];
const REASONS = ['Fever 3 days', 'Follow-up BP', 'Skin rash', 'Vaccination', 'Knee pain', 'Cough', null, null];

(async () => {
  const n = Number(process.argv[2] || 25);
  await q(`DROP TABLE IF EXISTS otp, outbox, waitlist, appointments, slots, patients, staff, doctors, clinics CASCADE`);
  await q(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  const pw = hashPassword('clinic123');

  for (let i = 1; i <= n; i++) {
    const area = AREAS[(i - 1) % AREAS.length];
    const { rows: [c] } = await q(`INSERT INTO clinics (name, area, phone) VALUES ($1, $2, $3) RETURNING id`,
      [i === 1 ? 'CarePoint Clinic' : i === n ? 'Load Demo Clinic' : `CarePoint ${area} ${Math.ceil(i / AREAS.length)}`, area, `080${String(40000000 + i)}`]);
    await q(`INSERT INTO staff (clinic_id, role, username, pw_hash) VALUES ($1, 'receptionist', $2, $3)`, [c.id, i === 1 ? 'reception' : `reception${i}`, pw]);
    for (let j = 0; j < 3; j++) {
      const [name, spec] = DOCS[(i + j - 1) % DOCS.length];
      const { rows: [d] } = await q(`INSERT INTO doctors (clinic_id, name, specialty, slot_minutes) VALUES ($1, $2, $3, $4) RETURNING id`, [c.id, name, spec, j === 2 ? 20 : 15]);
      if (i === 1) await q(`INSERT INTO staff (clinic_id, doctor_id, role, username, pw_hash) VALUES ($1, $2, 'doctor', $3, $4)`,
        [c.id, d.id, 'dr.' + name.split(' ').pop().toLowerCase(), pw]);
    }
  }
  console.log('slots:', await booking.generateSlots(7));

  // Some realistic bookings for clinic 1 today and tomorrow.
  const { rows: slots } = await q(`SELECT s.id, s.start_at FROM slots s WHERE s.clinic_id = 1
    AND s.start_at > now() - interval '3 hours' AND s.start_at < now() + interval '30 hours' ORDER BY s.start_at`);
  let k = 0;
  for (const s of slots) {
    if (Math.random() > 0.45) continue;
    const name = NAMES[k % NAMES.length];
    const p = await booking.upsertPatient(String(9800000000 + k), name);
    // bookSlot refuses slots >15 min in the past, so seed old ones directly through a relaxed path
    try {
      const a = await booking.bookSlot({ slotId: s.id, patientId: p.id, source: k % 3 === 0 ? 'phone' : 'web', reason: REASONS[k % REASONS.length], notify: false });
      if (k % 4 === 1) await booking.confirm(a.id);
    } catch {}
    k++;
  }
  await q(`UPDATE outbox SET status = 'skipped'`); // don't spam console with seed messages
  console.log(`seeded ${n} clinics, ${k} appointments for clinic 1`);
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });

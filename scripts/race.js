// External race: N patients (each OTP-verified) hit POST /api/book for the same slot at once.
// Usage: node scripts/race.js [baseUrl=http://localhost:3000] [n=200] [doctorId=4]   (server must run with DEMO_MODE on)
const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const n = Number(process.argv[3] || 200);
const doctorId = Number(process.argv[4] || 4);
const j = (r) => r.json();
const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

(async () => {
  const day = new Date(Date.now() + 864e5).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const slots = await fetch(`${base}/api/doctors/${doctorId}/slots?day=${day}`).then(j);
  const slot = slots.find((s) => s.left === 1);
  if (!slot) throw new Error('no free slot');
  console.log(`slot ${slot.id} @ ${slot.start_at}; verifying ${n} phones…`);
  const run = Date.now() % 100000;
  const verifies = [];
  for (let i = 0; i < n; i += 25) {   // verify in batches (setup, not part of the race)
    verifies.push(...await Promise.all(Array.from({ length: Math.min(25, n - i) }, async (_, k) => {
      const phone = String(7000000000 + run * 1000 + i + k).slice(0, 10);
      const { demo_code } = await post('/api/otp/send', { phone }).then(j);
      return (await post('/api/otp/verify', { phone, code: demo_code }).then(j)).verify;
    })));
  }
  console.log('firing…');
  const t0 = Date.now();
  const res = await Promise.all(verifies.map((verify, i) => post('/api/book', { slot_id: Number(slot.id), name: `Racer ${i}`, verify, notify: false })
    .then((r) => r.status).catch(() => 0)));
  const counts = res.reduce((m, s) => ((m[s] = (m[s] || 0) + 1), m), {});
  console.log({ ms: Date.now() - t0, counts, pass: counts[201] === 1 });
  process.exit(counts[201] === 1 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

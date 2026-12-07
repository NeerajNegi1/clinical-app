// Morning-peak simulation: R bookings/minute plus 10x slot-list reads, for D seconds.
// Usage: node scripts/peak.js [baseUrl] [bookingsPerMin=1000] [seconds=30]
// Uses /api/demo internals-free path: OTP verify (demo mode) -> book random free slots.
const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const perMin = Number(process.argv[3] || 1000), secs = Number(process.argv[4] || 30);
const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
const lat = { read: [], book: [] }, codes = {};
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.floor(s.length * p)] || 0); };

async function timed(kind, fn) {
  const t = performance.now();
  try { const r = await fn(); codes[`${kind}:${r.status}`] = (codes[`${kind}:${r.status}`] || 0) + 1; await r.text(); }
  catch { codes[`${kind}:err`] = (codes[`${kind}:err`] || 0) + 1; }
  lat[kind].push(performance.now() - t);
}

(async () => {
  const clinics = await fetch(`${base}/api/clinics?q=`).then((r) => r.json());
  const docs = (await Promise.all(clinics.map((c) => fetch(`${base}/api/clinics/${c.id}/doctors`).then((r) => r.json())))).flat();
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const tomorrow = new Date(Date.now() + 864e5).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const total = Math.round(perMin * secs / 60);
  console.log(`${docs.length} doctors; ${total} bookings + ${total * 10} reads over ${secs}s; pre-verifying phones…`);
  const run = Date.now() % 10000, verifies = [];
  for (let i = 0; i < total; i += 50) verifies.push(...await Promise.all(Array.from({ length: Math.min(50, total - i) }, async (_, k) => {
    const phone = String(8000000000 + run * 10000 + i + k).slice(0, 10);
    const { demo_code } = await post('/api/otp/send', { phone }).then((r) => r.json());
    return (await post('/api/otp/verify', { phone, code: demo_code }).then((r) => r.json())).verify;
  })));
  const gap = (secs * 1000) / total, jobs = [];
  const t0 = Date.now();
  for (let i = 0; i < total; i++) {
    const d = docs[Math.floor(Math.random() * docs.length)];
    for (let r = 0; r < 10; r++) jobs.push(timed('read', () => fetch(`${base}/api/doctors/${d.id}/slots?day=${Math.random() < 0.5 ? day : tomorrow}`)));
    jobs.push(timed('book', async () => {
      const s = await fetch(`${base}/api/doctors/${d.id}/slots?day=${tomorrow}`).then((r) => r.json());
      const pick = s[Math.floor(Math.random() * Math.min(5, s.length))];
      return post('/api/book', { slot_id: Number(pick?.id || 0), name: 'Peak Patient', verify: verifies[i], notify: false });
    }));
    await new Promise((r) => setTimeout(r, gap));
  }
  await Promise.all(jobs);
  console.log({ seconds: (Date.now() - t0) / 1000, codes,
    read_ms: { p50: pct(lat.read, 0.5), p95: pct(lat.read, 0.95), p99: pct(lat.read, 0.99) },
    book_ms: { p50: pct(lat.book, 0.5), p95: pct(lat.book, 0.95), p99: pct(lat.book, 0.99) } });
})();

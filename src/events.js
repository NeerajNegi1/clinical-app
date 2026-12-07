// Live updates for receptionist screens.
// Every API instance LISTENs on one Postgres channel and fans events out over SSE to
// the screens connected to it, so any instance can serve any clinic (no sticky sessions).
const { Client } = require('pg');
const config = require('./config');
const { q } = require('./db');

const subs = new Map(); // clinicId -> Set(res)
let listener;

async function start() {
  listener = new Client({ connectionString: config.databaseUrl, ssl: require('./db').pool.options.ssl });
  listener.on('error', (e) => { console.error('[events] listener error', e.message); setTimeout(start, 2000); });
  await listener.connect();
  await listener.query('LISTEN clinic_events');
  listener.on('notification', (msg) => {
    let ev; try { ev = JSON.parse(msg.payload); } catch { return; }
    const set = subs.get(String(ev.clinic_id));
    if (!set) return;
    const line = `event: change\ndata: ${msg.payload}\n\n`;
    for (const res of set) res.write(line);
  });
  setInterval(() => { for (const set of subs.values()) for (const r of set) r.write(': ping\n\n'); }, 25000).unref();
}

function subscribe(clinicId, res) {
  const k = String(clinicId);
  if (!subs.has(k)) subs.set(k, new Set());
  subs.get(k).add(res);
  res.on('close', () => subs.get(k)?.delete(res));
}

// Use the same client as the write when inside a transaction: NOTIFY is delivered on COMMIT.
async function publish(clinicId, type, data = {}, client = null) {
  const payload = JSON.stringify({ clinic_id: clinicId, type, ...data });
  await (client || { query: q }).query('SELECT pg_notify($1, $2)', ['clinic_events', payload]);
}

const screenCount = () => [...subs.values()].reduce((a, s) => a + s.size, 0);

module.exports = { start, subscribe, publish, screenCount };

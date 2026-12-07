// Seeds demo data on first boot of a fresh database; no-op otherwise.
const { q, pool } = require('../src/db');
(async () => {
  const { rows } = await q(`SELECT to_regclass('public.clinics') IS NOT NULL AS has`);
  const n = rows[0].has ? (await q('SELECT count(*)::int AS n FROM clinics')).rows[0].n : 0;
  await pool.end();
  if (!n) require('child_process').execFileSync('node', [require('path').join(__dirname, 'seed.js'), '25'], { stdio: 'inherit' });
})().catch((e) => { console.error(e); process.exit(1); });

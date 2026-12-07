const { Pool } = require('pg');
const config = require('./config');

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: config.pgPoolMax,
  ssl: /sslmode=require|neon\.tech|supabase|render\.com/.test(config.databaseUrl) ? { rejectUnauthorized: false } : undefined,
});
pool.on('error', (e) => console.error('[pg] idle client error', e.message));

async function q(text, params) {
  return pool.query(text, params);
}

async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

module.exports = { pool, q, tx };

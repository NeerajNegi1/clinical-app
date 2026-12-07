const path = require('path');
const fs = require('fs');
const express = require('express');
const compression = require('compression');
const config = require('./config');
const { q, pool } = require('./db');
const events = require('./events');
const messages = require('./messages');
const booking = require('./booking');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(compression());
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
  next();
});
app.use(express.json({ limit: '10kb' }));

app.get('/healthz', async (req, res) => {
  await q('SELECT 1');
  res.json({ ok: true, screens: events.screenCount(), pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } });
});
app.post('/healthz', (req, res) => res.json({ ok: true }));

app.use('/api', require('./routes/public'));
app.use('/api/staff', require('./routes/staff'));
app.use('/api/demo', require('./routes/demo').router);
app.use('/webhooks', require('./routes/inbound'));
app.use('/', require('./routes/link'));
app.use(express.static(path.join(__dirname, '..', 'public'), {
  maxAge: '1h', setHeaders: (res, p) => { if (p.endsWith('.html')) res.set('Cache-Control', 'no-cache'); },
}));
app.get('/staff', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'staff', 'index.html')));

app.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.code || 'error', message: status >= 500 ? 'Something went wrong' : err.message });
});

async function main() {
  await q(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
  await events.start();
  if (config.runWorker) {
    messages.startWorker();
    const gen = () => booking.generateSlots(7).catch((e) => console.error('[slots]', e.message));
    gen(); setInterval(gen, 3600e3).unref();
  }
  app.listen(config.port, () => console.log(`clinic app on ${config.publicUrl} (port ${config.port})`));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { app, main };

const crypto = require('crypto');

const env = process.env;
module.exports = {
  port: Number(env.PORT || 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://localhost:5432/clinic_app',
  publicUrl: (env.PUBLIC_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  // HMAC secret for staff session cookies and patient verify tokens.
  secret: env.APP_SECRET || (() => {
    if (env.NODE_ENV === 'production') throw new Error('APP_SECRET is required in production');
    return 'dev-secret-' + crypto.createHash('sha256').update(__dirname).digest('hex').slice(0, 16);
  })(),
  demoMode: env.DEMO_MODE !== 'false',          // shows OTP on screen, enables /api/demo/*
  inboundSecret: env.INBOUND_SECRET || 'dev-inbound',
  pgPoolMax: Number(env.PG_POOL_MAX || 20),
  runWorker: env.RUN_WORKER !== 'false',        // run outbox worker in-process (split out in prod)
  tz: 'Asia/Kolkata',
  // Per-message cost (paise). WhatsApp utility template in India ≈ ₹0.12–0.14, DLT SMS ≈ ₹0.15–0.25.
  cost: { whatsapp: 14, sms: 22 },
  costCapPaisePerAppt: 100,
};

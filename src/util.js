const crypto = require('crypto');
const config = require('./config');

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

const b64u = (buf) => buf.toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

// Patient link token: 22 chars (~128 bits) = HMAC(secret, random salt).
// DB stores salt + sha256(token). We can re-derive the token for later messages,
// but a leaked DB alone cannot produce working links.
const tokenFromSalt = (salt) => b64u(crypto.createHmac('sha256', config.secret).update(salt).digest()).slice(0, 22);
function newLinkToken() {
  const salt = crypto.randomBytes(16);
  const token = tokenFromSalt(salt);
  return { token, salt, hash: sha256(token) };
}

// Small signed tokens: payload.sig (HMAC-SHA256). Used for staff sessions + verified-phone tokens.
function sign(obj) {
  const p = b64u(Buffer.from(JSON.stringify(obj)));
  const s = b64u(crypto.createHmac('sha256', config.secret).update(p).digest()).slice(0, 32);
  return `${p}.${s}`;
}
function verify(tok) {
  if (typeof tok !== 'string' || !tok.includes('.')) return null;
  const [p, s] = tok.split('.');
  const exp = b64u(crypto.createHmac('sha256', config.secret).update(p).digest()).slice(0, 32);
  if (s.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(exp))) return null;
  try {
    const obj = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (obj.exp && obj.exp < Date.now()) return null;
    return obj;
  } catch { return null; }
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32);
  return `${b64u(salt)}:${b64u(h)}`;
}
function checkPassword(pw, stored) {
  const [salt, h] = stored.split(':');
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'base64url'), 32);
  return crypto.timingSafeEqual(got, Buffer.from(h, 'base64url'));
}

function normPhone(p) {
  const d = String(p || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  if (!/^[6-9]\d{9}$/.test(d)) throw new HttpError(400, 'bad_phone', 'Enter a valid 10-digit mobile number');
  return d;
}
function cleanName(n) {
  const s = String(n || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (s.length < 2) throw new HttpError(400, 'bad_name', 'Enter the patient name');
  return s;
}
const firstName = (n) => String(n).split(' ')[0];

const fmtTime = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: config.tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(d));
const fmtDate = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: config.tz, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(d));
// YYYY-MM-DD in IST
const istDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: config.tz }).format(new Date(d));

// Tiny fixed-window rate limiter (per instance; Redis/edge WAF in prod).
function rateLimit({ windowMs, max, key = (req) => req.ip }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const k = key(req);
    const n = (hits.get(k) || 0) + 1;
    hits.set(k, n);
    if (n > max) return res.status(429).json({ error: 'rate_limited', message: 'Too many requests, try again shortly' });
    next();
  };
}

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

module.exports = { HttpError, newLinkToken, tokenFromSalt, sha256, sign, verify, hashPassword, checkPassword, normPhone, cleanName, firstName, fmtTime, fmtDate, istDay, rateLimit, ah, esc };

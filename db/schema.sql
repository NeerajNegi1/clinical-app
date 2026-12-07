-- Clinic appointments schema (PostgreSQL 14+)
-- Design notes:
--  * A slot row is the unit of contention. Booking = one conditional UPDATE on that row
--    (booked < capacity). Postgres row locks serialise concurrent bookers, so with
--    capacity = 1 exactly one transaction wins. capacity > 1 only when a doctor overbooks.
--  * Patient links carry a random token; we store only its SHA-256 hash.
--  * The visit reason lives on the appointment and is never selected by patient-facing queries.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS clinics (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  area        TEXT NOT NULL,
  phone       TEXT NOT NULL,
  timezone    TEXT NOT NULL DEFAULT 'Asia/Kolkata'
);

CREATE TABLE IF NOT EXISTS doctors (
  id                 BIGSERIAL PRIMARY KEY,
  clinic_id          BIGINT NOT NULL REFERENCES clinics(id),
  name               TEXT NOT NULL,
  specialty          TEXT NOT NULL,
  slot_minutes       INT  NOT NULL DEFAULT 15,
  avg_consult_min    NUMERIC(5,1) NOT NULL DEFAULT 12,  -- rolling average, drives wait-time ETA
  overbook_per_slot  INT  NOT NULL DEFAULT 0 CHECK (overbook_per_slot BETWEEN 0 AND 3),
  running_late_min   INT  NOT NULL DEFAULT 0              -- set from receptionist screen
);
CREATE INDEX IF NOT EXISTS doctors_clinic_idx ON doctors(clinic_id);

CREATE TABLE IF NOT EXISTS staff (
  id          BIGSERIAL PRIMARY KEY,
  clinic_id   BIGINT NOT NULL REFERENCES clinics(id),
  doctor_id   BIGINT REFERENCES doctors(id),           -- set when role = 'doctor'
  role        TEXT NOT NULL CHECK (role IN ('receptionist','doctor')),
  username    TEXT NOT NULL UNIQUE,
  pw_hash     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS patients (
  id          BIGSERIAL PRIMARY KEY,
  phone       TEXT NOT NULL UNIQUE,        -- E.164-ish, 10-digit Indian mobile
  name        TEXT NOT NULL,
  lang        TEXT NOT NULL DEFAULT 'en',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS slots (
  id          BIGSERIAL PRIMARY KEY,
  doctor_id   BIGINT NOT NULL REFERENCES doctors(id),
  clinic_id   BIGINT NOT NULL REFERENCES clinics(id),
  start_at    TIMESTAMPTZ NOT NULL,
  capacity    INT NOT NULL DEFAULT 1 CHECK (capacity >= 1),
  booked      INT NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','blocked')),
  CONSTRAINT  slot_not_over_capacity CHECK (booked >= 0 AND booked <= capacity),
  UNIQUE (doctor_id, start_at)
);
CREATE INDEX IF NOT EXISTS slots_doctor_day_idx ON slots(doctor_id, start_at);

CREATE TABLE IF NOT EXISTS appointments (
  id            BIGSERIAL PRIMARY KEY,
  slot_id       BIGINT NOT NULL REFERENCES slots(id),
  doctor_id     BIGINT NOT NULL REFERENCES doctors(id),
  clinic_id     BIGINT NOT NULL REFERENCES clinics(id),
  patient_id    BIGINT NOT NULL REFERENCES patients(id),
  start_at      TIMESTAMPTZ NOT NULL,
  status        TEXT NOT NULL DEFAULT 'booked' CHECK (status IN
                  ('booked','confirmed','cancelled','checked_in','in_consult','done','no_show')),
  source        TEXT NOT NULL CHECK (source IN ('app','web','phone','walkin','waitlist')),
  reason        TEXT,                       -- staff-only. Never rendered on patient links.
  link_salt     BYTEA NOT NULL,             -- token = HMAC(APP_SECRET, salt); a DB dump alone can't forge links
  link_hash     BYTEA NOT NULL UNIQUE,      -- sha256(token), used for lookup
  cancelled_by  TEXT CHECK (cancelled_by IN ('patient','clinic')),
  rebooked_to   BIGINT,                     -- set when moved; old link forwards to the new visit
  checked_in_at TIMESTAMPTZ,
  consult_start TIMESTAMPTZ,
  consult_end   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- one live booking per patient per slot (stops double-tap duplicates)
CREATE UNIQUE INDEX IF NOT EXISTS appt_one_live_per_patient_slot
  ON appointments(slot_id, patient_id) WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS appt_clinic_day_idx ON appointments(clinic_id, start_at);
CREATE INDEX IF NOT EXISTS appt_doctor_day_idx ON appointments(doctor_id, start_at);

-- Patients waiting for an earlier slot with a doctor on a day.
CREATE TABLE IF NOT EXISTS waitlist (
  id          BIGSERIAL PRIMARY KEY,
  doctor_id   BIGINT NOT NULL REFERENCES doctors(id),
  patient_id  BIGINT NOT NULL REFERENCES patients(id),
  day         DATE NOT NULL,
  status      TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','offered','fulfilled','expired')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (doctor_id, patient_id, day)
);

-- Transactional outbox: rows are written in the same transaction as the booking,
-- a worker sends them. Guarantees "booked => message eventually sent" with no dual-write.
CREATE TABLE IF NOT EXISTS outbox (
  id            BIGSERIAL PRIMARY KEY,
  appointment_id BIGINT REFERENCES appointments(id),
  patient_id    BIGINT REFERENCES patients(id),
  kind          TEXT NOT NULL,     -- booked | reminder_24h | reminder_2h | delay | clinic_cancel | slot_offer
  channel       TEXT NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp','sms')),
  body          TEXT NOT NULL,
  send_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','skipped')),
  attempts      INT NOT NULL DEFAULT 0,
  cost_paise    INT,
  sent_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS outbox_due_idx ON outbox(send_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS outbox_appt_idx ON outbox(appointment_id);

CREATE TABLE IF NOT EXISTS otp (
  phone       TEXT PRIMARY KEY,
  code_hash   TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  tries       INT NOT NULL DEFAULT 0
);

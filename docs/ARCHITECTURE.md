# Architecture and infrastructure

## 1. Load: what we size for

| | Today | In 18 months | What it means for the system |
|---|---|---|---|
| Clinics / live receptionist screens | 400 / 400 | 1,500 / 1,500 | 1,500 long-lived SSE connections. One Node process can hold 10k+. |
| Appointments per day | 18,000 | 70,000 | About 0.8 writes/s on average. Small. |
| Morning peak | 200 bookings/min | **1,000 bookings/min** | About 17 bookings/s, plus around 10× that in slot-list reads (about 170 rps). |
| Messages per day | 18,000 | about 175,000 (2.5 per appointment) | Outbox worker. Provider rate limits matter more than our own throughput. |
| Rows per year | | about 25M appointments, about 65M outbox rows | Partition `appointments` and `outbox` by month once past about 50M rows. |

**Conclusion:** at this scale one well-indexed Postgres primary is enough. The hard part is correctness: no double-booking, no lost messages, and nothing leaked on links. We build for that first and keep the stack small: **Node + Postgres, and nothing else is required.**

Measured on a laptop (Node 18 + Postgres 16, single instance, `scripts/peak.js`) at **1,000 bookings/min plus 10,000 slot reads/min**:
slot reads p95 **14 ms**, bookings p95 **22 ms**, 0 errors.
The 200-way race finishes in about 100 ms with exactly 1 winner (`scripts/race.js`, `/demo.html`).

## 2. Production topology (AWS ap-south-1, Mumbai)

The data stays in India, in line with the DPDP Act 2023.

```
 Patients (₹8k Android, 3G)           Receptionists (1,500 screens)
        │  HTTPS                                │ HTTPS + SSE
        ▼                                       ▼
 ┌──────────────── CloudFront (edge in Mumbai / Chennai / Delhi / Hyderabad) ───────────────┐
 │  static app shell: cached 1h, ~5 KB gzipped                                              │
 │  GET /api/doctors/:id/slots: cached 3s + stale-while-revalidate 10s (absorbs refresh storms) │
 │  everything else: passed through                                                           │
 └──────────────────────────────────────────┬────────────────────────────────────────────────┘
                                            ▼
                              ALB (idle timeout 120s for SSE)
                                            ▼
          ┌──────────── ECS Fargate: api service (2–6 tasks, CPU autoscale) ─────────────┐
          │  Express app: patient API, /a/<token> link pages, staff API, SSE fan-out     │
          │  each task keeps 1 LISTEN connection → fans out to its own SSE clients       │
          └───────────────┬──────────────────────────────────────────────┬───────────────┘
                          │ pg (via RDS Proxy)                           │ NOTIFY / LISTEN
                          ▼                                              │
          ┌──────── RDS PostgreSQL 16, Multi-AZ (db.r6g.large) ◄─────────┘
          │  slots, appointments, outbox, waitlist …
          └───────────────▲─────────────────────────
                          │ SELECT … FOR UPDATE SKIP LOCKED
          ┌───────────────┴──── ECS: worker service (1–2 tasks, RUN_WORKER) ─────┐
          │  outbox sender, slot generator (hourly), retries + SMS fallback       │
          └───────────────┬───────────────────────────────────────────────────────┘
                          ▼
     WhatsApp Business API (Gupshup / Meta Cloud API)  ──fallback──►  DLT SMS (MSG91)
                          │
     Inbound replies "1" / "2"  ──►  POST /webhooks/inbound
```

* **Why no Redis or queue?** Postgres already does the jobs we would give them. Row locks serialise booking. `LISTEN/NOTIFY` fans events out to every API task, so there are no sticky sessions. `SKIP LOCKED` turns the outbox into a safe multi-worker queue. That is one less moving part to run at 1,500 clinics. Redis comes in only for *cross-instance* rate limiting, or if the CDN micro-cache isn't enough.
* **Scaling path:** add API tasks (they're stateless). Add a read replica for `/board` and the slot list if CPU on the primary goes above 50%. Partition by month past about 50M rows. Shard by `clinic_id` only beyond about 20k clinics. Every query is already clinic- or doctor-scoped.
* **Rough cost:** RDS Multi-AZ r6g.large about $350/mo, Fargate 3×0.5 vCPU about $60, CloudFront and ALB about $40. Under **$500/mo** at 70k appointments/day, which is about ₹0.6 per appointment for infra.

## 3. The race: "200 people, one freed slot, exactly one gets it"

The entire booking is one statement inside one transaction (`src/booking.js → bookSlot`):

```sql
WITH s AS (
  UPDATE slots SET booked = booked + 1
  WHERE id = $1 AND status = 'open' AND booked < capacity AND start_at > now() - interval '15 minutes'
  RETURNING id, doctor_id, clinic_id, start_at
)
INSERT INTO appointments (...) SELECT ... FROM s RETURNING id;
-- + outbox rows + pg_notify, then COMMIT
```

* The first transaction locks the slot row. The other 199 queue on that lock. Postgres re-evaluates `booked < capacity` for each of them against the committed row (READ COMMITTED re-check), so they match 0 rows and get **409 "just taken"**.
* `CHECK (booked <= capacity)` is the backstop in the schema itself. `UNIQUE (slot_id, patient_id) WHERE status <> 'cancelled'` stops double-tap duplicates.
* **Overbooking is the doctor's decision only.** `capacity = 1 + overbook_per_slot`. Only a logged-in *doctor* can change it, for their own slots (`doctorOnly()`). The receptionist gets a 403. The race demo with capacity 2 or 3 gives exactly 2 or 3 winners.
* The lock is held for one statement plus a few inserts (sub-millisecond), so even a hot slot doesn't slow down the rest of the clinic.
* No distributed lock or Redis counter is needed, and so there is no cache-vs-DB disagreement.

Run it: `/demo.html` in the browser, or `npm run race -- https://host 200`. The verdict comes from the database (`booked`, live appointments), not from the HTTP codes alone.

## 4. How each product directive is met

| Directive | Implementation |
|---|---|
| Confirm or cancel without the app or a login | Each booking gets a link `/a/<22-char token>`. It is a server-rendered HTML page with plain `<form>` posts, so it **works with JavaScript off**. Patients can also reply **1 / 2** to WhatsApp or SMS (`/webhooks/inbound`), which covers feature phones. |
| Works for phone bookings | Receptionist bookings go through the same `bookSlot` and the same outbox, so the patient gets the same link. Nothing is different downstream. |
| No extra work for staff; the receptionist screen is the source of truth | Patient confirms, cancels and reschedules appear on the board live (SSE from Postgres NOTIFY, about 250 ms). Staff never re-enter anything. Visits that are unconfirmed and less than 3h away get an amber **"Unconfirmed — call"** tag. That is the only nudge, and it replaces calling everyone. |
| Never double-booked unless the doctor overbooks | See §3. |
| ₹8,000 phone, patchy data | No framework. App shell about 5 KB gzipped (HTML + JS + CSS). The link page is about 2 KB gzipped (with CSS) and needs no JS. A service worker caches the shell. Fetch has a 10s timeout and retries POSTs only on network failure, with a "slow network" banner. 48px tap targets. System fonts only. |
| Health data: minimum on links, never the reason | Link shows first name, date and time, doctor name, clinic and area. **No specialty** (an oncologist's or psychiatrist's name already says something). **Never the reason**: it lives only on the appointment, and no patient-facing query selects it. Messages carry no reason or specialty either. The token is HMAC(secret, random salt). The DB stores salt + SHA-256, so a DB dump alone can't produce working links. Links expire 2 days after the visit. Headers: `no-store`, `Referrer-Policy: no-referrer`, `noindex`. Rate-limited. |
| Messaging under ₹1 per appointment | Typical cost: booked (1) + 2h reminder (1) + 24h reminder (only if booked more than 26h ahead) = **2–3 × ₹0.14 ≈ ₹0.30–0.45**. Reminders are skipped for cancelled visits, and the 24h reminder is skipped if already confirmed. **A hard cap in the worker skips any message that would push an appointment past ₹1.** The board header shows actual ₹/appointment. |

## 5. How the build targets each goal

| Goal | Levers in this build | How we'd measure |
|---|---|---|
| **No-shows 22% → 12%** | Confirm and cancel in one tap or one reply. 24h confirm request and 2h reminder. Desk calls only unconfirmed patients. Cancelling is easy, so people cancel instead of ghosting, and freed slots go to the **waitlist** (first tap wins, through the same atomic booking). | `no_show / (attended + no_show)` per clinic per week (shown on the board). A/B by clinic cohort. |
| **Average wait 55 → 30 min** | Live **expected time** on the link, refreshed every 60s with no JS. Lateness is detected automatically (consult start vs slot time) plus a one-tap ±10 min on the desk. At 20+ min late, patients due in the next 3h get **one** delay message, so they arrive later instead of waiting. A rolling average consult time per doctor. Overbooking is an explicit doctor choice, not a desk habit. | `consult_start − checked_in_at` (on the board as "avg wait"). |
| **Clinic cancellations 40 → under 15 per quarter** | **Block time / leave** on the desk blocks open slots *before* patients book into them. Patients already booked get a one-tap reschedule page (their existing link turns into it) and an apology message. Only `cancelled_by='clinic'` counts. | Count per quarter, plus *lead time* of blocks (target: leave entered ≥ 48h ahead). |
| **Rating back to 4.2** | Removes the top complaints this brief implies: forced login and install, long waits, surprise cancellations. Next step (not built): ask for a rating only after `done` visits where the wait was under 20 min. | Store rating, weekly. |
| **Booking screen under 2 s at peak** | Tiny static shell from the CDN. The slot API is an index range scan (p95 14 ms locally at peak) behind a 3s CDN micro-cache. | RUM: time-to-slots-visible on real devices (p75 < 2s on 3G). |

## 6. Reliability and failure modes

* **Booked but no message:** impossible by construction. Outbox rows are written in the booking transaction. The worker retries 3× and then falls back to SMS.
* **Message for a cancelled visit:** cancel marks pending outbox rows `skipped`, and the worker re-checks status before sending.
* **API task dies:** SSE clients auto-reconnect (`retry: 3000`) to any task and reload the board on reconnect.
* **DB failover (Multi-AZ, about 60s):** bookings fail fast with a retry message. The patient app retries on network error. No booking is half-applied because each one is a single transaction.
* **Hot doctor at 9:00:00:** contention is per slot row, not per doctor or per clinic. Losers get a 409 in milliseconds and the UI refreshes the slot list.

## 7. Security

* Staff: scrypt password hashes, HMAC-signed HttpOnly SameSite cookie, every query scoped by `clinic_id`, rate-limited login.
* Patients: phone OTP only to *book* online. Links need no login, by design. They're bearer tokens with 128 bits of entropy, scoped to one visit, and they expire.
* Inbound webhook needs a shared secret. In production, verify the provider signature too.
* To add before go-live: an audit log of staff actions, provider signature verification, a WAF / cross-instance rate limits (Redis), and DLT template registration.

## 8. What is stubbed in this build

* **The messaging provider** is a console adapter (`src/messages.js → provider.send`). Swapping in Gupshup, Meta or MSG91 is one function.
* **OTP** is shown on screen in `DEMO_MODE`. In production it's sent by SMS.
* Templates are English only. The `patients.lang` column exists for Hindi and regional templates.
* The native app can use the same JSON API (`/api/*`).

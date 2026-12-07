# CarePoint: clinic appointments (Case 1)

The build has three parts:

* a patient booking web app
* a no-login patient link for confirm, cancel, reschedule and live wait time
* a live receptionist screen

It's built so a slot can't be double-booked unless the doctor chooses to overbook.

**Stack:** Node 18+, Express and PostgreSQL. The only runtime dependencies are `express`, `pg` and `compression`. There's no frontend build step.

## Run locally

```bash
createdb clinic_app            # or: docker compose up -d db
npm install
npm run seed                   # 25 clinics, 75 doctors, 7 days of slots, sample visits
npm start                      # http://localhost:3000
```

Or run everything in Docker: `docker compose up --build`, then `docker compose exec app node scripts/seed.js`.

| URL | What |
|---|---|
| `/` | Patient booking: clinic → doctor → day → time → name and phone → OTP (shown on screen in demo mode) → booked, plus a link |
| `/a/<token>` | Patient link from the SMS or WhatsApp message. Confirm, cancel, change time, live expected time, waitlist. Works with no JS. |
| `/staff` | Receptionist screen. Login `reception` / `clinic123`. Doctor view: `dr.sharma` / `clinic123` (can set overbooking). |
| `/demo.html` | **Load demo:** 200 simultaneous requests for one freed slot, verified against the DB. |

## The load demonstration

```bash
curl -XPOST localhost:3000/api/demo/race -H 'content-type: application/json' -d '{"n":200}'
# → {"status_counts":{"201":1,"409":199},"db_after":{"booked":1,"capacity":1,"live_appointments":1},"pass":true,...}

npm run race -- http://localhost:3000 200     # external client, full OTP flow per racer
npm run peak -- http://localhost:3000 1000 30 # 1,000 bookings/min + 10x reads
```

Also try `{"n":200,"capacity":2}`. When a doctor has chosen to overbook, exactly 2 requests win.

Measured locally:

* race: 1/200 winners, about 100 ms total
* peak at 1,000 bookings/min: slot read p95 14 ms, booking p95 22 ms, 0 errors

## Layout

```
db/schema.sql          tables, constraints (CHECK booked <= capacity, partial unique index)
src/booking.js         the booking core: atomic book / cancel / reschedule / waitlist / leave
src/messages.js        transactional outbox, templates, worker, ₹1/appointment cost cap
src/events.js          Postgres LISTEN/NOTIFY → SSE fan-out to receptionist screens
src/routes/public.js   patient JSON API (clinics, doctors, slots, OTP, book)
src/routes/link.js     /a/<token> and /o/<offer> server-rendered patient pages
src/routes/staff.js    receptionist and doctor API (board, phone booking, status, delay, block, overbook)
src/routes/inbound.js  WhatsApp/SMS replies "1" confirm, "2" cancel
src/routes/demo.js     race demonstration
public/                patient app (vanilla JS), staff screen, link CSS, service worker
docs/ARCHITECTURE.md   infra, capacity math, how each directive and goal is met
```

## Deploy

* **Render (free):** push to GitHub, then New → Blueprint (`render.yaml`). It seeds on first boot. Set `PUBLIC_URL` to the service URL.
* **Anywhere with Docker + Postgres:** the env vars are `DATABASE_URL`, `APP_SECRET`, `PUBLIC_URL`, `DEMO_MODE` (`false` in real production), `RUN_WORKER`.

Infra design for 1,500 clinics is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

// Patient booking app. Vanilla JS, no framework, ~6 KB: fast on low-end Android over 3G.
(function () {
  var $app = document.getElementById('app'), $net = document.getElementById('net');
  var S = { clinic: null, doctor: null, day: null, slot: null, phone: '', name: '', verify: null };
  try { var saved = JSON.parse(localStorage.getItem('me') || '{}'); S.phone = saved.phone || ''; S.name = saved.name || ''; } catch (e) {}

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var TZ = 'Asia/Kolkata';
  function fmtTime(d) { return new Date(d).toLocaleTimeString('en-IN', { timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: true }); }
  function fmtDay(d) { return new Date(d).toLocaleDateString('en-IN', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' }); }
  function isoDay(d) { return new Date(d).toLocaleDateString('en-CA', { timeZone: TZ }); }

  // fetch with timeout + retries for patchy mobile data. POSTs retry only on network failure.
  function api(path, body, tries) {
    tries = tries == null ? 3 : tries;
    var ctl = window.AbortController ? new AbortController() : null;
    var t = setTimeout(function () { ctl && ctl.abort(); }, 10000);
    return fetch('/api' + path, {
      method: body ? 'POST' : 'GET', signal: ctl && ctl.signal,
      headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      clearTimeout(t); $net.hidden = true;
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) { var e = new Error(j.message || 'Error'); e.status = r.status; e.code = j.error; throw e; } return j; });
    }, function (e) {
      clearTimeout(t);
      if (tries > 1) { $net.hidden = false; return new Promise(function (res) { setTimeout(res, 1500); }).then(function () { return api(path, body, tries - 1); }); }
      $net.hidden = true; var err = new Error('No internet connection. Please try again.'); err.status = 0; throw err;
    });
  }

  function render(html) { $app.innerHTML = html; window.scrollTo(0, 0); var f = $app.querySelector('[autofocus]'); if (f) f.focus(); }
  function on(sel, ev, fn) { var els = $app.querySelectorAll(sel); for (var i = 0; i < els.length; i++) els[i].addEventListener(ev, fn); }
  function back(fn) { on('.back', 'click', fn); }

  // 1. Clinic
  function clinics() {
    render('<h2>Find your clinic</h2><input id="q" placeholder="Clinic name or area" autocomplete="off" aria-label="Search clinics"><ul class="list" id="res"><li class="muted">Loading…</li></ul>');
    var timer, $q = document.getElementById('q');
    function search() {
      api('/clinics?q=' + encodeURIComponent($q.value)).then(function (rows) {
        var res = document.getElementById('res'); if (!res) return;
        res.innerHTML = rows.length ? rows.map(function (c) { return '<li><button data-id="' + c.id + '" data-name="' + esc(c.name) + '">' + esc(c.name) + '<small>' + esc(c.area) + '</small></button></li>'; }).join('') : '<li class="muted">No clinics found</li>';
        on('#res button', 'click', function () { S.clinic = { id: this.dataset.id, name: this.dataset.name }; doctors(); });
      }).catch(showErr);
    }
    $q.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(search, 250); });
    search();
  }

  // 2. Doctor
  function doctors() {
    render('<button class="back">‹ Clinics</button><h2>' + esc(S.clinic.name) + '</h2><p class="muted">Choose a doctor</p><ul class="list" id="res"><li class="muted">Loading…</li></ul>');
    back(clinics);
    api('/clinics/' + S.clinic.id + '/doctors').then(function (rows) {
      document.getElementById('res').innerHTML = rows.map(function (d) { return '<li><button data-id="' + d.id + '" data-name="' + esc(d.name) + '">' + esc(d.name) + '<small>' + esc(d.specialty) + '</small></button></li>'; }).join('');
      on('#res button', 'click', function () { S.doctor = { id: this.dataset.id, name: this.dataset.name }; S.day = isoDay(Date.now()); slots(); });
    }).catch(showErr);
  }

  // 3. Day + slot
  function slots(msg) {
    var days = [];
    for (var i = 0; i < 7; i++) days.push(isoDay(Date.now() + i * 864e5));
    render('<button class="back">‹ Doctors</button><h2>' + esc(S.doctor.name) + '</h2>' + (msg ? '<p class="err">' + esc(msg) + '</p>' : '') +
      '<div class="days" role="group" aria-label="Day">' + days.map(function (d, i) {
        return '<button data-d="' + d + '" aria-pressed="' + (d === S.day) + '">' + (i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : fmtDay(d + 'T12:00:00+05:30')) + '</button>';
      }).join('') + '</div><div class="grid" id="g"><p class="muted">Loading times…</p></div>');
    back(doctors);
    on('.days button', 'click', function () { S.day = this.dataset.d; slots(); });
    api('/doctors/' + S.doctor.id + '/slots?day=' + S.day).then(function (rows) {
      var g = document.getElementById('g'); if (!g) return;
      if (!rows.length) { g.innerHTML = '<p class="muted" style="grid-column:1/-1">No free times this day. Try another day.</p>'; return; }
      var html = '', last = '';
      rows.forEach(function (s) {
        var h = Number(new Date(s.start_at).toLocaleString('en-US', { timeZone: TZ, hour: 'numeric', hour12: false }));
        var sess = h < 13 ? 'Morning' : 'Evening';
        if (sess !== last) { html += '<div class="sess">' + sess + '</div>'; last = sess; }
        html += '<button data-id="' + s.id + '" data-t="' + s.start_at + '">' + fmtTime(s.start_at) + '</button>';
      });
      g.innerHTML = html;
      on('#g button', 'click', function () { S.slot = { id: this.dataset.id, start_at: this.dataset.t }; details(); });
    }).catch(showErr);
  }

  // 4. Name + phone + OTP
  function details(err) {
    render('<button class="back">‹ Times</button><div class="card"><div class="big">' + fmtTime(S.slot.start_at) + '</div>' + fmtDay(S.slot.start_at) + ' · ' + esc(S.doctor.name) + '</div>' +
      (err ? '<p class="err">' + esc(err) + '</p>' : '') +
      '<form id="f"><label for="n">Patient name</label><input id="n" required minlength="2" autocomplete="name" value="' + esc(S.name) + '">' +
      '<label for="p">Mobile number</label><input id="p" required inputmode="numeric" autocomplete="tel" pattern="[0-9+ ]{10,14}" placeholder="10-digit mobile" value="' + esc(S.phone) + '">' +
      '<button class="btn" id="go">' + (S.verify ? 'Book this time' : 'Send code') + '</button></form>');
    back(function () { slots(); });
    document.getElementById('f').addEventListener('submit', function (e) {
      e.preventDefault();
      S.name = document.getElementById('n').value.trim(); S.phone = document.getElementById('p').value.trim();
      try { localStorage.setItem('me', JSON.stringify({ name: S.name, phone: S.phone })); } catch (x) {}
      var b = document.getElementById('go'); b.disabled = true; b.textContent = 'Please wait…';
      if (S.verify) return book();
      api('/otp/send', { phone: S.phone }, 2).then(otp).catch(function (x) { details(x.message); });
    });
  }

  function otp(r) {
    render('<button class="back">‹ Back</button><h2>Enter the code</h2><p class="muted">We sent a 4-digit code to ' + esc(S.phone) + '</p>' +
      (r && r.demo_code ? '<p class="hint">Demo mode: your code is <b>' + r.demo_code + '</b></p>' : '') +
      '<form id="f"><input id="c" inputmode="numeric" autocomplete="one-time-code" maxlength="4" required autofocus aria-label="Code"><p class="err" id="e"></p><button class="btn" id="go">Verify & book</button></form>');
    back(function () { details(); });
    document.getElementById('f').addEventListener('submit', function (e) {
      e.preventDefault();
      var b = document.getElementById('go'); b.disabled = true;
      api('/otp/verify', { phone: S.phone, code: document.getElementById('c').value }, 2).then(function (j) { S.verify = j.verify; book(); })
        .catch(function (x) { document.getElementById('e').textContent = x.message; b.disabled = false; });
    });
  }

  function book() {
    api('/book', { slot_id: Number(S.slot.id), name: S.name, verify: S.verify }, 2).then(function (a) {
      render('<h2>You are booked ✓</h2><div class="card"><div class="big">' + fmtTime(a.start_at) + '</div>' + fmtDay(a.start_at) + '<br>' + esc(a.doctor) + '<br>' + esc(a.clinic) + '</div>' +
        '<p>We have sent a link to your phone by WhatsApp/SMS. Use it to confirm, cancel, change the time or see the live waiting time — no app or login needed.</p>' +
        '<a class="btn" href="' + esc(a.link) + '">Open my visit link</a><button class="btn" style="background:none;color:var(--accent);border:1px solid var(--line)" id="again">Book another</button>');
      document.getElementById('again').addEventListener('click', clinics);
    }).catch(function (x) {
      if (x.code === 'slot_taken' || x.code === 'already_booked') return slots(x.message);
      if (x.code === 'verify_required') { S.verify = null; }
      details(x.message);
    });
  }

  function showErr(e) { var d = document.createElement('p'); d.className = 'err'; d.textContent = e.message; $app.appendChild(d); }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
  clinics();
})();

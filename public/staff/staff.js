// Receptionist screen: whole clinic day, live via SSE. Single source of truth for the front desk.
(function () {
  var TZ = 'Asia/Kolkata';
  var ME = null, BOARD = null, DAY = null, bookSlot = null, es = null, reloadT = null, changed = {};
  var $ = function (id) { return document.getElementById(id); };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmtTime(d) { return new Date(d).toLocaleTimeString('en-IN', { timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: true }); }
  function isoDay(d) { return new Date(d).toLocaleDateString('en-CA', { timeZone: TZ }); }
  function toast(m) { var t = $('toast'); t.textContent = m; t.hidden = false; clearTimeout(t._t); t._t = setTimeout(function () { t.hidden = true; }, 3500); }

  function api(path, body) {
    return fetch('/api/staff' + path, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.status === 401 && path !== '/login') { showLogin(); throw new Error('Please sign in'); }
        if (!r.ok) throw new Error(j.message || j.error || 'Error'); return j; }); });
  }

  function showLogin() { $('desk').hidden = true; $('login').hidden = false; if (es) { es.close(); es = null; } }
  $('lf').addEventListener('submit', function (e) {
    e.preventDefault();
    api('/login', { username: $('u').value.trim(), password: $('pw').value }).then(boot).catch(function (x) { $('le').textContent = x.message; });
  });
  $('out').addEventListener('click', function () { api('/logout', {}).then(showLogin); });

  function boot() {
    return api('/me').then(function (me) {
      ME = me; DAY = DAY || me.today;
      $('login').hidden = true; $('desk').hidden = false;
      $('cname').textContent = me.clinic.name + ' · ' + me.clinic.area;
      $('role').textContent = me.role === 'doctor' ? '(doctor view)' : '(reception)';
      $('day').value = DAY;
      connect(); load(); stats();
    });
  }

  function shiftDay(n) { var d = new Date(DAY + 'T12:00:00+05:30'); d.setDate(d.getDate() + n); DAY = isoDay(d); $('day').value = DAY; load(); }
  $('prev').onclick = function () { shiftDay(-1); };
  $('next').onclick = function () { shiftDay(1); };
  $('today').onclick = function () { DAY = ME.today; $('day').value = DAY; load(); };
  $('day').onchange = function () { DAY = this.value; load(); };

  function load() { return api('/board?day=' + DAY).then(function (b) { BOARD = b; render(); }).catch(function (x) { toast(x.message); }); }
  function stats() {
    api('/stats').then(function (s) {
      var ns = s.attended_or_missed ? Math.round(100 * s.no_shows / s.attended_or_missed) : 0;
      $('stats').textContent = '30d: no-show ' + ns + '% · avg wait ' + (s.avg_wait_min == null ? '–' : s.avg_wait_min + 'm') + ' · msg ₹' + (Number(s.paise_per_appt || 0) / 100).toFixed(2) + '/appt';
    }).catch(function () {});
  }

  // SSE: any instance can serve this; events come from Postgres NOTIFY.
  function connect() {
    if (es) es.close();
    es = new EventSource('/api/staff/stream');
    es.onopen = function () { $('live').className = 'live on'; $('live').textContent = '● live'; load(); };
    es.onerror = function () { $('live').className = 'live off'; $('live').textContent = '● reconnecting'; };
    es.addEventListener('change', function (e) {
      try { var ev = JSON.parse(e.data); if (ev.appointment_id) changed[ev.appointment_id] = 1; } catch (x) {}
      clearTimeout(reloadT); reloadT = setTimeout(function () { load(); stats(); }, 250);
    });
  }

  var LABEL = { booked: 'Booked', confirmed: 'Confirmed', checked_in: 'Waiting', in_consult: 'With doctor', done: 'Done', no_show: 'No-show', cancelled: 'Cancelled' };
  var ACTS = {
    booked: [['checked_in', 'Arrived'], ['no_show', 'No-show']], confirmed: [['checked_in', 'Arrived'], ['no_show', 'No-show']],
    checked_in: [['in_consult', 'Send in']], in_consult: [['done', 'Done']], no_show: [['checked_in', 'Arrived late']],
  };

  function render() {
    var now = Date.now(), isDoc = ME.role === 'doctor';
    var dmeta = {}; BOARD.doctors.forEach(function (d) { dmeta[d.id] = d; });
    var byslot = {}; BOARD.appointments.forEach(function (a) { (byslot[a.slot_id] = byslot[a.slot_id] || []).push(a); });
    $('cols').innerHTML = ME.doctors.map(function (doc) {
      var dm = dmeta[doc.id] || doc, late = dm.running_late_min || 0;
      var slots = BOARD.slots.filter(function (s) { return String(s.doctor_id) === String(doc.id); });
      var waiting = BOARD.appointments.filter(function (a) { return String(a.doctor_id) === String(doc.id) && a.status === 'checked_in'; }).length;
      var mine = isDoc && String(ME.doctor_id) === String(doc.id);
      var head = '<div class="colh"><div class="name">' + esc(doc.name) + ' <span class="muted">· ' + esc(doc.specialty) + '</span></div>' +
        '<div class="tools"><span class="late' + (late >= 20 ? ' hot' : '') + '" title="Running late — patients due in 3h get one SMS at 20+ min">Late <button data-late="' + doc.id + '" data-v="' + Math.max(0, late - 10) + '">−</button><b>' + late + ' min</b><button data-late="' + doc.id + '" data-v="' + (late + 10) + '">+</button></span>' +
        '<span class="tag">' + waiting + ' waiting</span><span class="tag" title="Rolling average consult time">~' + Number(dm.avg_consult_min).toFixed(0) + ' min/pt</span>' +
        '<button data-block="' + doc.id + '" title="Doctor leave / blocked time">Block…</button>' +
        (mine ? '<label class="muted">Overbook <select data-ob="' + doc.id + '">' + [0, 1, 2].map(function (n) { return '<option' + (n === dm.overbook_per_slot ? ' selected' : '') + ' value="' + n + '">+' + n + '</option>'; }).join('') + '</select></label>' : '') +
        '</div></div>';
      var hidden = 0;
      var body = slots.map(function (s) {
        var appts = byslot[s.id] || [], past = new Date(s.start_at).getTime() < now - 15 * 60e3;
        if (past && !appts.length) { hidden++; return ''; }  // empty past slots: just noise at the desk
        var free = s.status === 'open' && s.booked < s.capacity && !past;
        var live = appts.filter(function (a) { return a.status !== 'cancelled'; });
        var nc = appts.length - live.length;
        var cells = live.map(function (a) { return apptHtml(a, now); }).join('');
        if (nc) cells += '<details class="cx"><summary>' + nc + ' cancelled</summary>' + appts.filter(function (a) { return a.status === 'cancelled'; }).map(function (a) { return apptHtml(a, now); }).join('') + '</details>';
        if (s.status === 'blocked') cells += '<span class="muted">Blocked <button class="add" data-unblock="' + s.id + '">Unblock</button></span>';
        else if (free) cells += '<button class="add" data-book="' + s.id + '" data-t="' + s.start_at + '">+ Book' + (s.capacity > 1 ? ' (' + (s.capacity - s.booked) + ' left)' : '') + '</button>';
        if (mine && !past) cells += '<span class="muted" style="font-size:.75rem">cap <select data-cap="' + s.id + '">' + [1, 2, 3].map(function (n) { return '<option' + (n === s.capacity ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select></span>';
        return '<div class="slot' + (past ? ' past' : '') + (s.status === 'blocked' ? ' blocked' : '') + '"><div class="t">' + fmtTime(s.start_at) + '</div><div class="b">' + (cells || '<span class="muted">—</span>') + '</div></div>';
      }).join('');
      if (hidden) body = '<div class="hidden-past">' + hidden + ' earlier empty slot' + (hidden > 1 ? 's' : '') + ' hidden</div>' + body;
      if (!slots.length) body = '<p class="muted" style="padding:12px">No sessions this day</p>';
      return '<section class="col">' + head + body + '</section>';
    }).join('');
    changed = {};
  }

  function apptHtml(a, now) {
    var start = new Date(a.start_at).getTime();
    var risk = a.status === 'booked' && start > now && start - now < 3 * 3600e3;  // unconfirmed and soon: call them
    var acts = (ACTS[a.status] || []).map(function (x) { return '<button data-st="' + x[0] + '" data-id="' + a.id + '">' + x[1] + '</button>'; }).join('');
    if (a.status === 'booked' || a.status === 'confirmed') acts += '<button data-cancel="' + a.id + '">Cancel</button><button data-resend="' + a.id + '" title="Re-send the confirm/cancel link">Resend link</button>';
    var wait = a.status === 'checked_in' && a.checked_in_at ? ' · waiting ' + Math.round((now - new Date(a.checked_in_at)) / 60e3) + 'm' : '';
    return '<div class="appt st-' + a.status + (risk ? ' risk' : '') + (changed[a.id] ? ' flash' : '') + '">' +
      '<div class="who"><b>' + esc(a.name) + '</b><span class="tag' + (a.status === 'confirmed' ? ' ok' : risk ? ' warn' : '') + '">' + (risk ? 'Unconfirmed — call' : LABEL[a.status]) + '</span></div>' +
      '<div class="meta"><a href="tel:' + esc(a.phone) + '">' + esc(a.phone) + '</a><span>' + esc(a.source) + '</span>' + (a.reason ? '<span>' + esc(a.reason) + '</span>' : '') + (a.cancelled_by ? '<span>by ' + esc(a.cancelled_by) + '</span>' : '') + wait + '</div>' +
      (acts ? '<div class="acts">' + acts + '</div>' : '') + '</div>';
  }

  // One delegated handler for the whole board.
  $('cols').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    var d = b.dataset, p;
    if (d.st) p = api('/appointments/' + d.id + '/status', { status: d.st });
    else if (d.cancel) { if (!window.confirm('Cancel this visit? The slot is released and waitlisted patients are offered it.')) return; p = api('/appointments/' + d.cancel + '/cancel', { by: 'patient' }); }
    else if (d.resend) p = api('/appointments/' + d.resend + '/resend', {}).then(function (r) { toast('Link re-sent' + (r.link ? ': ' + r.link : '')); });
    else if (d.late) p = api('/doctors/' + d.late + '/delay', { minutes: Number(d.v) }).then(function (r) { if (r.notified) toast(r.notified + ' patients told about the delay'); });
    else if (d.unblock) p = api('/slots/' + d.unblock + '/unblock', {});
    else if (d.block) return block(d.block);
    else if (d.book) return openBook(d.book, d.t);
    if (p) { b.disabled = true; p.then(load).catch(function (x) { toast(x.message); b.disabled = false; }); }
  });
  $('cols').addEventListener('change', function (e) {
    var s = e.target;
    if (s.dataset.ob) api('/doctors/' + s.dataset.ob + '/overbook', { per_slot: Number(s.value) }).then(function (r) { toast('Overbooking set for ' + r.slots_updated + ' future slots'); load(); }).catch(function (x) { toast(x.message); });
    if (s.dataset.cap) api('/slots/' + s.dataset.cap + '/capacity', { capacity: Number(s.value) }).then(load).catch(function (x) { toast(x.message); load(); });
  });

  function block(docId) {
    var from = window.prompt('Block from (HH:MM, ' + DAY + ')', '17:00'); if (!from) return;
    var to = window.prompt('Block until (HH:MM)', '20:00'); if (!to) return;
    api('/doctors/' + docId + '/block', { from: DAY + 'T' + from + ':00+05:30', to: DAY + 'T' + to + ':00+05:30' })
      .then(function (r) { toast('Blocked. ' + r.affected + ' patients sent a one-tap reschedule link.'); load(); }).catch(function (x) { toast(x.message); });
  }

  function openBook(slotId, t) {
    bookSlot = slotId; $('bt').textContent = 'Book ' + fmtTime(t); $('be').textContent = '';
    $('bn').value = ''; $('bp').value = ''; $('br').value = ''; $('bgo').disabled = false;
    $('dlg').showModal(); $('bn').focus();
  }
  $('bf').addEventListener('submit', function (e) {
    if (e.submitter && e.submitter.value === 'cancel') return;
    e.preventDefault();
    $('bgo').disabled = true;
    api('/book', { slot_id: Number(bookSlot), name: $('bn').value, phone: $('bp').value, reason: $('br').value, source: $('bs').value })
      .then(function (r) { $('dlg').close(); toast('Booked. Link sent to patient' + (r.link ? ': ' + r.link : '')); load(); })
      .catch(function (x) { $('be').textContent = x.message; $('bgo').disabled = false; if (/taken/.test(x.message)) load(); });
  });

  // Refresh "waiting Xm" timers and past/future shading every minute.
  setInterval(function () { if (BOARD) render(); }, 60e3);
  boot().catch(function () {});
})();

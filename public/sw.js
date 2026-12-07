// Cache the app shell so repeat visits open instantly even on 2G. API calls always go to network.
var C = 'shell-v1', SHELL = ['/', '/app.css', '/app.js', '/link.css'];
self.addEventListener('install', function (e) { e.waitUntil(caches.open(C).then(function (c) { return c.addAll(SHELL); })); self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k !== C; }).map(function (k) { return caches.delete(k); })); })); });
self.addEventListener('fetch', function (e) {
  var u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || SHELL.indexOf(u.pathname) < 0) return;
  // stale-while-revalidate
  e.respondWith(caches.open(C).then(function (c) { return c.match(e.request).then(function (hit) {
    var net = fetch(e.request).then(function (r) { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(function () { return hit; });
    return hit || net;
  }); }));
});

const CACHE = 'lanchat-v6';
const ASSETS = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'vendor/qrcode.js', 'vendor/jsQR.js', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Internet bo'lmasa ham ochiladi: keshdan beradi, fonda yangilaydi
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/ws')) return;
  if (u.pathname.endsWith('/api/info')) { e.respondWith(fetch(e.request).catch(() => new Response('{}', { headers: { 'content-type': 'application/json' } }))); return; }
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((cached) => {
    const net = fetch(e.request).then((res) => { if (res && res.ok) { const c = res.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); } return res; })
      .catch(() => cached || caches.match('index.html'));
    return cached || net;
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if ('focus' in c) return c.focus();
    return self.clients.openWindow('./');
  }));
});

// Ilova yopiq paytda server yuborgan bildirishnoma
self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (_) {}
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    if (list.some((c) => c.visibilityState === 'visible')) return;
    const ring = d.tag === 'ring';
    return self.registration.showNotification(d.title || 'LAN Chat', { body: d.body || 'Yangi xabar', icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: ring ? 'ring' : 'msg', renotify: true, requireInteraction: ring, vibrate: ring ? [600, 200, 600, 200, 600, 200, 600] : [120, 60, 120] });
  }));
});

// Offline support + push notifications (timer alerts, mirrored to Apple Watch on iPhone).
const CACHE = 'betternotes-v18';
const ASSETS = [
  './', './index.html', './styles.css', './icon.svg', './icon-180.png', './icon-192.png', './icon-512.png', './manifest.webmanifest',
  './js/app.js', './js/db.js', './js/sanitize.js', './js/enex.js', './js/api.js', './js/sync.js', './js/push.js',
  './js/timer.js', './js/exercises.js', './js/workouts.js', './js/books.js', './js/downloads.js', './js/audiometa.js', './js/icons.js', './js/ui.js',
  './js/records.js', './js/chart.js', './js/pages.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // API calls, including audiobook streams and downloads (api/books/...), always go to the network:
  // caching them here would store a second copy of every book.
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/api/')) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req)
        .then((res) => { if (res.ok) cache.put(req, res.clone()); return res; })
        .catch(() => cached);
      return cached || network;
    })
  );
});

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { title: e.data?.text() }; }
  e.waitUntil(
    self.registration.showNotification(data.title || 'BetterNotes', {
      body: data.body || '',
      tag: data.tag || 'bn-timer',
      renotify: true,
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      vibrate: [300, 100, 300],
      data: { url: data.url || './#timer' },
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const c = list[0];
      if (c) return c.focus();
      return self.clients.openWindow(e.notification.data?.url || './');
    })
  );
});

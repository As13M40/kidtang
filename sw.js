// Service worker: caches the app shell so the app opens offline. API calls (Apps Script) are never cached.
const VERSION = 'kidtang-v31';
const SHELL = ['./', 'index.html', 'style.css', 'calc.js', 'logic.js', 'app.js', 'manifest.webmanifest',
  'fonts/mali-thai-400-normal.woff2', 'fonts/mali-thai-700-normal.woff2', 'fonts/mali-latin-400-normal.woff2', 'fonts/mali-latin-700-normal.woff2',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'no-cache' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // network first so updates arrive quickly; fall back to cache when offline
  e.respondWith(
    // no-cache: always revalidate with the server (cheap 304) instead of trusting the browser's 10-minute cache
    fetch(e.request.url, { cache: 'no-cache', credentials: 'same-origin' }).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request).then((r) => r || caches.match('index.html')))
  );
});

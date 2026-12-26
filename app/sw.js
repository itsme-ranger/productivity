// Bump VERSION on every release.
const VERSION = 'v5';
const CORE_FILES = ['./', 'index.html', 'style.css', 'logic.js', 'app.js'];
const OPTIONAL_FILES = ['manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => e.waitUntil((async () => {
  const c = await caches.open(VERSION);
  await c.addAll(CORE_FILES);
  await Promise.all(OPTIONAL_FILES.map(f => c.add(f).catch(() => {})));
})()));

self.addEventListener('activate', e => e.waitUntil(
  caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim())
));

self.addEventListener('message', e => {
  if (e.data === 'update') self.skipWaiting();
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  e.respondWith(
    caches.match(e.request).then(hit => {
      if (hit) return hit;
      return fetch(e.request).catch(() => {
        if (e.request.mode === 'navigate') return caches.match('index.html');
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      });
    })
  );
});

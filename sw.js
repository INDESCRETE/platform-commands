// Offline support: app shell is pre-cached; the MediaPipe library, WASM and model are
// cached the first time they load, so the app works in a gym with no signal afterwards.
const V = 'plc-v6';
const SHELL = ['./', 'index.html', 'styles.css', 'js/app.js', 'js/lifts.js', 'js/pose.js', 'js/audio.js', 'js/session.js',
  'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const external = url.origin !== location.origin;
  // External assets are versioned/immutable: cache first. Own files: network first, cache fallback.
  e.respondWith(external
    ? caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => { if (r.ok) { const c2 = r.clone(); caches.open(V).then((c) => c.put(e.request, c2)); } return r; }))
    : fetch(e.request, { cache: 'no-cache' }).then((r) => { if (r.ok) { const c2 = r.clone(); caches.open(V).then((c) => c.put(e.request, c2)); } return r; }).catch(() => caches.match(e.request)));
});

/*
 * Stratum offline service worker. Caches same-origin GETs after first load so the
 * installed app works with no network at all. Nothing is ever sent anywhere —
 * this only stores the app's own files in the browser's local cache.
 * Bump CACHE to invalidate after an upgrade.
 */
const CACHE = 'stratum-v1';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  event.respondWith(
    caches.match(event.request).then((hit) => {
      const fetchAndCache = fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(event.request, copy));
          }
          return res;
        })
        .catch(() => hit || caches.match('./index.html'));
      return hit || fetchAndCache;
    })
  );
});

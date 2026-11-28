/* Book Updates service worker: offline app shell. Relative paths only (works under a GitHub Pages sub-path).
   It caches ONLY the files below. Book-catalogue requests (Open Library, Google Books) are never cached here:
   the handler ignores every cross-origin request, so they go straight to the network; the app has its own cache. */
'use strict';

// scripts/build_site.py replaces the BUILD placeholder below with a hash of the precached files, so every change to the
// published files gets a new cache name, and 'activate' deletes the old caches.
var BUILD = '3be34bae97a1';
var CACHE = 'book-updates-v1.2-' + BUILD;

// PRECACHE-BEGIN (read by scripts/build_site.py and test/check_site.js; keep one quoted path per line)
var PRECACHE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './js/logic.js',
  './js/app.js',
  './vendor/jszip.min.js',
  './vendor/pdf.min.js',
  './vendor/pdf.worker.min.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png'
];
// PRECACHE-END

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE)
      .then(function (cache) { return cache.addAll(PRECACHE.map(function (p) { return new Request(p, { cache: 'reload' }); })); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.filter(function (k) { return k.indexOf('book-updates-') === 0 && k !== CACHE; })
          .map(function (k) { return caches.delete(k); }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  // Cross-origin (Open Library, Google Books, anything else): do not touch, do not cache.
  if (url.origin !== self.location.origin) return;
  var scopePath = new URL(self.registration.scope).pathname;
  if (url.pathname.indexOf(scopePath) !== 0) return;

  if (req.mode === 'navigate') {
    // App shell: cached index.html, network as fallback (first visit before install finished).
    event.respondWith(
      caches.open(CACHE).then(function (cache) {
        return cache.match('./index.html').then(function (hit) { return hit || fetch(req); });
      })
    );
    return;
  }
  // Same-origin static files: cache first, then network. Never store anything not in PRECACHE.
  event.respondWith(
    caches.open(CACHE).then(function (cache) {
      return cache.match(req, { ignoreSearch: true }).then(function (hit) { return hit || fetch(req); });
    })
  );
});

// Tapping a notification opens (or focuses) the app.
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) if ('focus' in list[i]) return list[i].focus();
      return self.clients.openWindow ? self.clients.openWindow('./') : undefined;
    })
  );
});

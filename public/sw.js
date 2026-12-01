const CACHE_NAME = 'agrispectra-v2';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/favicon.svg',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS);
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);

  // Firestore / Firebase API calls should bypass cache or handle offline natively
  const hostname = url.hostname;
  const isFirebaseOrGoogleApi =
    hostname === 'firestore.googleapis.com' ||
    hostname.endsWith('.firestore.googleapis.com') ||
    hostname.endsWith('.firebaseio.com') ||
    hostname.endsWith('.firebaseapp.com') ||
    hostname.endsWith('.googleapis.com');

  if (isFirebaseOrGoogleApi) {
    return;
  }

  // Network-first, cache-as-fallback. The previous stale-while-revalidate
  // strategy served whatever was already cached FIRST and only refreshed
  // the cache in the background for the *next* load -- so once a build was
  // cached once, every later real code fix (including bundled JS logic
  // fixes, not just assets) kept silently serving the old version forever,
  // surviving even full app reinstalls, since Cache Storage persists across
  // those. Always try the network first so a fix actually reaches the
  // device the moment it's online, and only fall back to cache offline.
  event.respondWith(
    fetch(event.request).then((networkResponse) => {
      if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
        const responseToCache = networkResponse.clone();
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(event.request, responseToCache);
        });
      }
      return networkResponse;
    }).catch(() => {
      return caches.match(event.request).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse;
        if (event.request.headers.get('accept')?.includes('text/html')) {
          return caches.match('/index.html');
        }
      });
    })
  );
});

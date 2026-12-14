/* Offline app shell. API calls and other origins always go to the network. */
const CACHE = 'ai-chat-shell-v24';
const SHELL = [
  './',
  './index.html',
  './css/app.css',
  './js/palette.js',
  './js/markdown.js',
  './js/icons.js',
  './js/store.js',
  './js/providers.js',
  './js/api.js',
  './js/search.js',
  './js/files.js',
  './js/sandbox.js',
  './js/agent.js',
  './js/ui.js',
  './js/app.js',
  './js/onboarding.js',
  './js/site-mode.js',
  './sandbox/frame.html?v=7',
  './sandbox/docgen.py?v=6',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(SHELL.map((url) => c.add(new Request(new URL(url, self.location.href).href, { cache: 'reload' })).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.origin !== location.origin) return;

  // Navigations: fresh HTML first, cached shell when offline.
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('./index.html', copy));
        }
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Scripts and styles: fresh copy first so a deploy never mixes old JS with
  // new HTML. Cached copy is the offline fallback.
  const isAsset = e.request.destination === 'script' || e.request.destination === 'style'
    || /\.(?:js|css)$/i.test(url.pathname);
  if (isAsset) {
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => caches.match(e.request, { ignoreSearch: true }))
    );
    return;
  }

  // Other static assets: serve from cache immediately, refresh in the background.
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then((hit) => {
      const refresh = fetch(e.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => null);
      if (hit) { e.waitUntil(refresh); return hit; }
      return refresh.then((res) => res || caches.match('./index.html'));
    })
  );
});

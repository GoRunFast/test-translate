const CACHE_NAME = 'bergamot-hybrid-pwa-v7';

const CORE_ASSETS = [
  './',
  './index.html',
  './app.js',
  './manifest.json',
  './bergamot.wrapper.js',
  './lib/bergamot-translator-worker.js',
  './lib/bergamot-translator-worker.wasm'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== 'bergamot-models-cache-v1')
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Внешние запросы (Hugging Face) не перехватываем — их кэширует воркер
  if (url.origin !== location.origin) return;

  // Модели не трогаем вообще — их качает и кэширует bergamot.wrapper.js
  if (url.pathname.includes('/models/')) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;

      return fetch(event.request).then((response) => {
        if (response.ok && url.pathname.includes('/lib/')) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      });
    })
  );
});
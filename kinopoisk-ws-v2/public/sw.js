// Service worker v2.
// Статика: сначала сеть, но не дольше 1,2 с. Если сеть медленная, сразу отдаём сохранённую копию
// и обновляем кэш в фоне, так что следующий визит уже свежий. Офлайн — из кэша.
// Запросы к /api/ не кэшируются.
// Меняй VERSION только когда меняется список APP_SHELL.
const VERSION = "v2";
const CACHE = `kinopoisk-ws-${VERSION}`;
const NETWORK_TIMEOUT_MS = 1200;

const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png"
];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;   // чужие домены (постеры) — в обход
  if (url.pathname.startsWith("/api/")) return;      // API — всегда сеть

  event.respondWith(serve(request));
});

const wait = ms => new Promise(resolve => setTimeout(() => resolve(null), ms));

async function serve(request) {
  const cache = await caches.open(CACHE);

  const network = fetch(request).then(response => {
    if (response.status === 200 && response.type === "basic") {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  });

  const cached = await cache.match(request, { ignoreSearch: true });
  if (!cached) {
    try {
      return await network;
    } catch {
      return offlineFallback(cache, request);
    }
  }

  // Копия есть: ждём сеть недолго, иначе отдаём копию
  const fresh = await Promise.race([network.catch(() => null), wait(NETWORK_TIMEOUT_MS)]);
  return fresh?.ok ? fresh : cached;
}

async function offlineFallback(cache, request) {
  if (request.mode === "navigate") {
    const shell = await cache.match("./index.html");
    if (shell) return shell;
  }
  return Response.error();
}

const CACHE = "storyhouse-shell-v1";
const SHELL = "/watch/index.html";
self.addEventListener("install", (event) => event.waitUntil(caches.open(CACHE).then((cache) => cache.add(SHELL))));
self.addEventListener("activate", (event) => event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (url.pathname.startsWith("/watch/")) event.respondWith(fetch(event.request).catch(() => caches.match(event.request).then((match) => match || caches.match(SHELL))));
});

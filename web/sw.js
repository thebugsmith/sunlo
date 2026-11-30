/* Shell + audio cache. Shell files are network-first so a deploy lands on the
   next load; audio is cache-first because the files are content-addressed by
   prompt id and never change. */
const SHELL = "pgr-shell-v12";
const FILES = ["/", "/index.html", "/app.js?v=10", "/intent.js?v=10", "/style.css?v=10", "/manifest.webmanifest", "/prompts.json"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((k) => k !== SHELL && k !== "pgr-audio").map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.pathname.startsWith("/pgr/api") || url.pathname.startsWith("/api/")) return;

  if (url.pathname.startsWith("/audio/")) {
    e.respondWith(caches.open("pgr-audio").then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }

  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      if (res.ok) (await caches.open(SHELL)).put(e.request, res.clone());
      return res;
    } catch (err) {
      const hit = await caches.match(e.request);
      return hit || Response.error();
    }
  })());
});

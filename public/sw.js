// Offline shell. Static files are fetched network-first (so a deploy is never
// masked by a stale copy) and fall back to the cache when offline or slow.
// /data/* is left alone: app.js keeps its own copy of each system file in
// the Cache API and decides when to refetch from index.json.
const CACHE = "le-shell-v3";
const SHELL = ["/", "style.css", "app.js", "search.js", "near.js", "icon.svg", "icon-192.png", "manifest.webmanifest"];
const SLOW_MS = 3000;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("le-shell-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/data/")) return;
  e.respondWith(networkFirst(e.request));
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const cached = (await cache.match(req, { ignoreSearch: req.mode === "navigate" })) || (req.mode === "navigate" ? await cache.match("/") : undefined);

  const network = fetch(req).then((res) => {
    if (res.ok) cache.put(req, res.clone());
    return res;
  });
  if (!cached) return network;

  const slow = new Promise((resolve) => setTimeout(() => resolve(cached), SLOW_MS));
  try {
    return await Promise.race([network, slow]);
  } catch {
    return cached;
  }
}

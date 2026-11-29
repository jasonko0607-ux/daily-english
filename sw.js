// Service worker for the home-screen app.
//
// Network first: with a connection every page and data file is fetched fresh
// (so new articles and code changes show up at once) and a copy is kept; with
// no connection the last stored copy is shown. Requests to other sites (the
// GitHub API, fonts, sources) are left alone.
//
// Bump VERSION when the list of app files changes.

const VERSION = "v2";
const CACHE = "daily-english-" + VERSION;
const SHELL = [
  "./",
  "index.html",
  "archive.html",
  "article.html",
  "review.html",
  "words.html",
  "settings.html",
  "prefs.js",
  "app.js",
  "style.css",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/apple-touch-icon.png",
  "data/index.json",
];
const TIMEOUT_MS = 6000; // a weak signal counts as offline after this long

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("daily-english-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Pages are stored without their query (article.html?d=…&n=2 is the same
// file for every article); the article text itself is in data/DATE.json.
function cacheKey(request) {
  const url = new URL(request.url);
  if (request.mode === "navigate" || url.pathname.endsWith(".html")) url.search = "";
  return url.href;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  const key = cacheKey(request);

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const network = fetch(request);
    try {
      const res = await withTimeout(network, TIMEOUT_MS);
      if (res.ok) await cache.put(key, res.clone());
      return res;
    } catch (e) {
      const cached = await cache.match(key);
      if (cached) {
        // Keep storing the fresh copy if the slow request finishes later.
        event.waitUntil(network.then((res) => res.ok && cache.put(key, res.clone())).catch(() => {}));
        return cached;
      }
      if (request.mode === "navigate") {
        const home = await cache.match(new URL("./", self.location).href);
        if (home) return home;
      }
      return network; // nothing stored: let the page show its own error
    }
  })());
});

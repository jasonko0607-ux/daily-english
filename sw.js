// Service worker for the home-screen app.
//
// Switching tabs should feel instant, so most files are served straight from
// the stored copy and refreshed in the background ("stale while revalidate"):
// pages, scripts, styles, icons and each day's issue (data/DATE.json). A new
// version of the app therefore shows up the next time a page is opened.
//
// The two lists that change during the day, data/index.json (new issue at
// 08:00) and data/marked.json (marked words), are fetched fresh when the
// network answers quickly, and fall back to the stored copy when it is slow
// or offline.
//
// Requests to other sites (the GitHub API, fonts, sources) are left alone.
// Bump VERSION when the list of app files changes.

const VERSION = "v5";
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
  "practice.js",
  "style.css",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/apple-touch-icon.png",
  "data/index.json",
];
const FRESH = /\/data\/(index|marked)\.json$/;
const FRESH_TIMEOUT_MS = 1500; // after this long the stored list is shown
const TIMEOUT_MS = 6000; // with nothing stored, a weak signal counts as offline after this long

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
    const cached = await cache.match(key);
    // Always ask the network too, and store what it returns for next time.
    // (cache: "no-cache" makes the browser check with the server rather than
    // reuse its own HTTP cache.)
    const network = fetch(request.url, { cache: "no-cache", credentials: "same-origin" })
      .then(async (res) => {
        if (res.ok) await cache.put(key, res.clone());
        return res;
      });
    event.waitUntil(network.catch(() => {}));

    if (cached && !FRESH.test(new URL(request.url).pathname)) return cached;

    try {
      return await withTimeout(network, cached ? FRESH_TIMEOUT_MS : TIMEOUT_MS);
    } catch (e) {
      if (cached) return cached;
      if (request.mode === "navigate") {
        const home = await cache.match(new URL("./", self.location).href);
        if (home) return home;
      }
      return network; // nothing stored: let the page show its own error
    }
  })());
});

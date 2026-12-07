// Renders the home page, article pages and the word list from the JSON files
// in data/. All content is inserted as text nodes, never as HTML.
//
// Marked words are saved to data/marked.json through the GitHub API, using a
// fine-grained token the reader pastes once per device (kept in localStorage).

const OWNER = "jasonko0607-ux";
const REPO = "daily-english";
const MARKED_PATH = "data/marked.json";
const TOKEN_KEY = "de_github_token";
const SCHEDULE = [3, 7, 14];

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function button(cls, text, onClick) {
  const b = el("button", cls, text);
  b.type = "button";
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

function badge(level) {
  const high = level.includes("800+");
  return el("span", "badge " + (high ? "high" : "mid"), "TOEIC " + level);
}

function articleUrl(date, n) {
  return "article.html?d=" + encodeURIComponent(date) + "&n=" + n;
}

function reviewUrl(date) {
  return "review.html?d=" + encodeURIComponent(date);
}

function link(text, href, cls) {
  const a = el("a", cls, text);
  a.href = href;
  return a;
}

async function loadJson(path) {
  const res = await fetch(path, { cache: "no-cache" });
  if (!res.ok) throw new Error(path + " " + res.status);
  return res.json();
}

// Like loadJson, but answers at once with the copy the service worker stored
// last time, and calls onChange(fresh) later if the network copy differs.
// Used for the lists that change during the day (the issue list, the words).
async function loadJsonQuick(path, onChange) {
  let stored = null;
  try {
    const hit = "caches" in window && (await caches.match(new URL(path, location.href).href));
    if (hit) stored = await hit.text();
  } catch (e) {}
  const fresh = fetch(path, { cache: "no-cache" }).then((res) => {
    if (!res.ok) throw new Error(path + " " + res.status);
    return res.text();
  });
  if (stored == null) return JSON.parse(await fresh);
  fresh.then((text) => {
    if (text !== stored && onChange) onChange(JSON.parse(text));
  }).catch(() => {});
  return JSON.parse(stored);
}

function showError(main, message) {
  main.replaceChildren(el("p", "empty", message));
}

// A study day runs from one 08:00 push to the next (Taipei time), so a word marked
// at 01:00 still belongs to the previous day's issue.
function studyDay() {
  const shifted = new Date(Date.now() - 8 * 3600 * 1000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(shifted);
}

function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------- Token and GitHub storage ----------

function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch (e) {
    return "";
  }
}

function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
    return true;
  } catch (e) {
    return false;
  }
}

function b64ToText(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function textToB64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function gh(path, options = {}, token = getToken()) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: "Bearer " + token,
  };
  if (options.body) headers["Content-Type"] = "application/json";
  return fetch("https://api.github.com/repos/" + OWNER + "/" + REPO + path, {
    ...options,
    headers,
    cache: "no-store",
  });
}

class AuthError extends Error {}

// Reads the word list. With a token it reads the repository directly, so a
// word marked a moment ago shows up at once; without one it reads the
// published copy, which can lag a minute behind.
// With `allowCached`, a network failure (offline) falls back to the published
// copy, which the service worker may have stored; saving never does this.
// Every successful read is also kept on the device (see cachedMarked).
async function readMarked(allowCached = false) {
  if (getToken()) {
    let res;
    try {
      res = await gh("/contents/" + MARKED_PATH + "?ref=main");
    } catch (e) {
      if (!allowCached) throw e;
      return { data: await loadJson(MARKED_PATH), sha: null, cached: true };
    }
    if (res.status === 404) return { data: { words: [] }, sha: null };
    if (res.status === 401 || res.status === 403) throw new AuthError();
    if (!res.ok) throw new Error("GitHub " + res.status);
    const file = await res.json();
    const data = JSON.parse(b64ToText(file.content));
    storeMarked(data);
    return { data, sha: file.sha };
  }
  try {
    const data = await loadJson(MARKED_PATH);
    storeMarked(data);
    return { data, sha: null };
  } catch (e) {
    return { data: { words: [] }, sha: null };
  }
}

// The last word list read or saved, kept on this device so the word list and
// the home page can show it at once while a fresh copy is fetched.
const MARKED_CACHE_KEY = "de_marked_cache";

function cachedMarked() {
  try {
    const data = JSON.parse(localStorage.getItem(MARKED_CACHE_KEY) || "null");
    return data && Array.isArray(data.words) ? data : null;
  } catch (e) {
    return null;
  }
}

function storeMarked(data) {
  try {
    localStorage.setItem(MARKED_CACHE_KEY, JSON.stringify(data));
  } catch (e) {}
}

// Applies change(data) to the latest word list and saves it. If the file
// changed in between (another device, or the morning job), it retries.
async function updateMarked(change, message) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, sha } = await readMarked();
    if (!Array.isArray(data.words)) data.words = [];
    if (change(data) === false) return false;
    const body = { message, branch: "main", content: textToB64(JSON.stringify(data, null, 2) + "\n") };
    if (sha) body.sha = sha;
    const res = await gh("/contents/" + MARKED_PATH, { method: "PUT", body: JSON.stringify(body) });
    if (res.ok) {
      storeMarked(data);
      return true;
    }
    if (res.status === 401 || res.status === 403) throw new AuthError();
    if (res.status !== 409 && res.status !== 422) throw new Error("GitHub " + res.status);
  }
  throw new Error("conflict");
}

// ---------- Small UI pieces ----------

let toastTimer = null;
function toast(message) {
  let t = document.getElementById("toast");
  if (!t) {
    t = el("div", "toast");
    t.id = "toast";
    t.setAttribute("role", "status");
    document.body.append(t);
  }
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

// Asks for the GitHub token in a dialog. Resolves true once a working token is saved.
function askToken() {
  return new Promise((resolve) => {
    const overlay = el("div", "modal");
    const box = el("div", "modal-box");
    const input = el("input", "modal-input");
    input.type = "password";
    input.placeholder = "github_pat_…";
    input.autocomplete = "off";
    const status = el("p", "modal-status");
    const close = (ok) => {
      overlay.remove();
      resolve(ok);
    };
    const save = button("btn primary", "儲存", async () => {
      const token = input.value.trim();
      if (!token) return;
      status.textContent = "確認中…";
      try {
        const res = await gh("/contents/data/index.json?ref=main", {}, token);
        if (!res.ok) throw new Error();
      } catch (e) {
        status.textContent = "這組金鑰無法讀取 daily-english，請確認是否複製完整、權限是否正確。";
        return;
      }
      if (!setToken(token)) {
        status.textContent = "這個瀏覽器無法儲存金鑰（可能是無痕模式）。";
        return;
      }
      close(true);
    });
    box.append(
      el("h2", "modal-title", "連結 GitHub"),
      el("p", null, "標記的單字會存到你的 GitHub 儲存庫。請貼上 daily-english 專用的金鑰，只需在這台裝置設定一次。"),
      input,
      status,
      el("div", "modal-actions")
    );
    box.lastChild.append(button("btn", "取消", () => close(false)), save);
    overlay.append(box);
    overlay.addEventListener("click", (ev) => ev.target === overlay && close(false));
    document.body.append(overlay);
    input.focus();
  });
}

async function markWord(text, context, ref) {
  const word = text.trim();
  if (!word) return;
  if (!navigator.onLine) return toast("離線中，連上網路後再標記「" + word + "」");
  if (!getToken() && !(await askToken())) return;
  toast("儲存中…");
  try {
    let existed = false;
    let again = 0;
    await updateMarked((data) => {
      existed = false;
      again = 0;
      const key = word.toLowerCase();
      const old = data.words.find((w) => w.word.toLowerCase() === key || (w.base || "").toLowerCase() === key);
      if (old) {
        // Marked again in another article: remember where, which raises its
        // priority, and start its review round over (see tools/review.py).
        if (markRefs(old).includes(ref)) {
          existed = true;
          return false;
        }
        const today = studyDay();
        old.marks = [...(old.marks || []), { marked_at: today, context, article: ref }];
        if (today > cycleStart(old)) old.cycle_start = today;
        again = markRefs(old).length;
        return;
      }
      data.words.push({
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        word,
        context,
        article: ref,
        marked_at: studyDay(),
        zh: "",
        pos: "",
        reviews: [],
      });
    }, "Mark word: " + word);
    toast(existed ? "「" + word + "」已經在單字本裡"
      : again ? "「" + word + "」第 " + again + " 次標記，已提高優先並重新開始複習"
      : "已標記「" + word + "」，約 1–2 分鐘後補上中文");
  } catch (e) {
    if (e instanceof AuthError) {
      setToken("");
      toast("金鑰已失效，請重新設定後再標記一次");
    } else {
      toast("儲存失敗，請稍後再試");
    }
  }
}

// ---------- App shell: tab bar, offline note, service worker ----------
//
// Every page loads app.js at the end of <body>, so the shell is set up here
// once for all pages.

const TABS = [
  { key: "home", icon: "🏠", label: "首頁", href: "./" },
  { key: "articles", icon: "📰", label: "文章", href: "archive.html" },
  { key: "review", icon: "🔁", label: "複習", href: "review.html" },
  { key: "words", icon: "📒", label: "單字庫", href: "words.html" },
  { key: "settings", icon: "⚙️", label: "設定", href: "settings.html" },
];
const APP_VERSION = "1.3 · 2026-12-05";

// ---------- Navigation memory ----------
//
// While the app stays open, each tab remembers the last page shown in it, and
// every page its scroll position, open translations / cards and (word list)
// search text. It is kept in sessionStorage, so closing the app (swiping it
// away) clears it and the app starts fresh from the home page.
//
// An article opened from the word list or the review page carries
// ?from=words / ?from=review: it then belongs to that tab and gets a link back.

const NAV_KEY = "de_nav";
const LIST_PAGES = { "archive.html": "articles", "words.html": "words", "review.html": "review" };
const BACK_LABELS = { articles: "← 文章列表", words: "← 返回單字庫", review: "← 返回複習" };

function navLoad() {
  try {
    return JSON.parse(sessionStorage.getItem(NAV_KEY) || "{}") || {};
  } catch (e) {
    return {};
  }
}

function navUpdate(change) {
  const nav = navLoad();
  change(nav);
  try {
    sessionStorage.setItem(NAV_KEY, JSON.stringify(nav));
  } catch (e) {}
}

function pageFile() {
  return location.pathname.split("/").pop() || "index.html";
}

// This page as a link relative to the site, e.g. "article.html?d=…&n=2".
function pageHref() {
  return (pageFile() === "index.html" ? "./" : pageFile()) + location.search;
}

// Key for per-page memory; the same article shares it however it was opened.
function pageKey() {
  const params = new URLSearchParams(location.search);
  params.delete("from");
  const q = params.toString();
  return pageFile() + (q ? "?" + q : "");
}

function fromTab() {
  const from = new URLSearchParams(location.search).get("from");
  return from === "words" || from === "review" ? from : null;
}

function currentTab() {
  const page = pageFile();
  if (page === "article.html") return fromTab() || "articles";
  if (page === "archive.html") return "articles";
  if (page === "review.html") return "review";
  if (page === "words.html") return "words";
  if (page === "settings.html") return "settings";
  return "home";
}

function recordPage() {
  navUpdate((nav) => {
    nav.tabs = nav.tabs || {};
    nav.tabs[currentTab()] = pageHref();
    const list = LIST_PAGES[pageFile()];
    if (list) {
      nav.lists = nav.lists || {};
      nav.lists[list] = pageHref();
    }
  });
}

// Scroll is saved only after the page has been drawn and its old position
// restored, so the empty "Loading…" page never overwrites it.
let scrollReady = false;
let scrollTimer = null;

function saveScroll() {
  if (!scrollReady) return;
  navUpdate((nav) => {
    nav.scroll = nav.scroll || {};
    nav.scroll[pageKey()] = Math.round(window.scrollY);
  });
}

// Called by each page once its content is on screen.
function restoreScroll() {
  const y = (navLoad().scroll || {})[pageKey()];
  if (y) requestAnimationFrame(() => window.scrollTo(0, y));
  scrollReady = true;
}

// Open/closed state of translations and review cards on this page, by id.
function openState() {
  return (navLoad().open || {})[pageKey()] || {};
}

function setOpen(id, isOpen) {
  navUpdate((nav) => {
    nav.open = nav.open || {};
    const key = pageKey();
    nav.open[key] = { ...(nav.open[key] || {}), [id]: isOpen };
  });
}

// Link to an article that belongs to the word list or review tab.
function articleFrom(href, from) {
  return href + "&from=" + from;
}

function articleCard(date, a) {
  const card = el("a", "card");
  card.href = articleUrl(date, a.n);
  card.append(badge(a.level), el("span", "c", a.category), el("span", "t", a.title));
  if (a.title_zh) card.append(el("span", "tz", a.title_zh));
  return card;
}

function setupShell() {
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  recordPage();
  window.addEventListener("scroll", () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(saveScroll, 150);
  }, { passive: true });
  // Pages change their own address (filters), so record it again on leaving.
  window.addEventListener("pagehide", () => {
    recordPage();
    saveScroll();
  });

  const active = currentTab();
  const memory = navLoad().tabs || {};
  const nav = el("nav", "tabbar");
  nav.setAttribute("aria-label", "主要功能");
  for (const t of TABS) {
    const a = el("a", "tab" + (t.key === active ? " on" : ""));
    // Another tab opens where it was left; the current one links to its start.
    a.href = (t.key !== active && memory[t.key]) || t.href;
    if (t.key === active) {
      a.setAttribute("aria-current", "page");
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        const rootKey = t.href === "./" ? "index.html" : t.href;
        const atRoot = pageKey() === rootKey && !(t.key === "words" && navLoad().wordsQ);
        navUpdate((n) => {
          if (n.tabs) delete n.tabs[t.key];
          if (n.lists) delete n.lists[t.key];
          if (n.scroll) delete n.scroll[rootKey];
          if (t.key === "words") delete n.wordsQ;
        });
        if (atRoot) window.scrollTo({ top: 0, behavior: "smooth" });
        else location.href = t.href;
      });
    }
    a.append(el("span", "tab-icon", t.icon), el("span", "tab-label", t.label));
    nav.append(a);
  }
  document.body.append(nav);
  document.body.classList.add("has-tabbar");

  // An app opened from the home screen has no browser back button: the
  // article's back link returns to the list it was opened from, which then
  // restores its own scroll position.
  document.querySelectorAll("a.back").forEach((a) => {
    const tab = fromTab() || "articles";
    a.textContent = BACK_LABELS[tab];
    a.href = (navLoad().lists || {})[tab] || { articles: "archive.html", words: "words.html", review: "review.html" }[tab];
  });

  const note = el("div", "offline", "離線中 · 顯示上次存下的內容，暫時不能標記單字");
  note.setAttribute("role", "status");
  const updateNote = () => (note.hidden = navigator.onLine);
  updateNote();
  document.body.prepend(note);
  window.addEventListener("online", updateNote);
  window.addEventListener("offline", updateNote);

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

setupShell();

// ---------- Home ----------

function isStandalone() {
  return navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
}

const INSTALL_HINT_KEY = "de_install_hint_closed";

// On an iPhone in Safari, explains once how to put the site on the home screen.
function installHint() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let closed = false;
  try {
    closed = localStorage.getItem(INSTALL_HINT_KEY) === "1";
  } catch (e) {}
  if (!ios || isStandalone() || closed) return null;
  const box = el("div", "install-hint");
  box.append(
    el("p", null, "📲 想像 App 一樣使用？在 Safari 點下方的「分享」按鈕，再選「加入主畫面」。"),
    button("mini", "知道了", () => {
      try {
        localStorage.setItem(INSTALL_HINT_KEY, "1");
      } catch (e) {}
      box.remove();
    })
  );
  return box;
}

function homeTile(href, icon, title, sub, cls) {
  const a = link("", href, "tile" + (cls ? " " + cls : ""));
  a.append(el("span", "tile-icon", icon), el("span", "tile-title", title));
  if (sub) a.append(el("span", "tile-sub", sub));
  return a;
}

async function renderHome() {
  const main = document.getElementById("main");
  let days;
  try {
    days = await loadJsonQuick("data/index.json", () => renderHome());
  } catch (e) {
    return showError(main, "無法載入文章列表。");
  }
  if (!days.length) return showError(main, "還沒有文章，明天早上 8 點見。");
  const day = days[0];
  const isToday = day.date === studyDay();

  // Fetch the newest issue right away: it holds the conversation practice
  // prompts, and its articles and review cards are then stored for reading
  // offline even before they are opened.
  const issue = loadJson("data/" + day.date + ".json").catch(() => null);

  // Counts come from the copy kept on the device when there is one; reading
  // the fresh list (which refreshes that copy) does not hold up the page.
  const fresh = readMarked(true).then((r) => r.data.words || []).catch(() => []);
  const kept = cachedMarked();
  const words = kept ? kept.words : await fresh;
  const learning = words.filter((w) => !isKept(w) && cycleReviews(w) < SCHEDULE.length).length;

  const parts = [];
  const hint = installHint();
  if (hint) parts.push(hint);

  parts.push(el("h2", "home-h", (isToday ? "📰 今日文章" : "📰 最新文章") + " · " + day.date));
  for (const a of day.articles) parts.push(articleCard(day.date, a));

  if (typeof practiceSection === "function") parts.push(practiceSection(day.date, await issue));

  const tiles = el("div", "tiles");
  tiles.append(
    homeTile(reviewUrl(day.date), "🔁", isToday ? "今日複習" : "最新複習",
      day.reviews ? day.reviews + " 個要複習的字" : "今天沒有要複習的字", "tile-review"),
    homeTile("words.html", "📒", "我的單字庫",
      words.length ? words.length + " 個字 · 複習中 " + learning : "還沒有標記的字"),
    homeTile("archive.html", "🗂", "過去文章", days.length + " 天 · " +
      days.reduce((n, d) => n + d.articles.length, 0) + " 篇")
  );
  parts.push(el("h2", "home-h", "✨ 功能"), tiles);

  main.replaceChildren(...parts);
  restoreScroll();
}

// ---------- Archive (all past articles) ----------

async function renderArchive() {
  const main = document.getElementById("main");
  let days;
  try {
    days = await loadJsonQuick("data/index.json", () => renderArchive());
  } catch (e) {
    return showError(main, "無法載入文章列表。");
  }
  if (!days.length) return showError(main, "還沒有文章，明天早上 8 點見。");

  // Word counts per day come from the published copy; if it is missing the
  // list simply shows no word links.
  const marked = new Map();
  try {
    for (const w of (cachedMarked() || (await loadJson(MARKED_PATH))).words || []) {
      for (const d of markDates(w)) marked.set(d, (marked.get(d) || 0) + 1);
    }
  } catch (e) {}

  const counts = new Map();
  for (const d of days) for (const a of d.articles) counts.set(a.category, (counts.get(a.category) || 0) + 1);
  const cats = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b));
  let filter = new URLSearchParams(location.search).get("c") || "all";
  if (filter !== "all" && !counts.has(filter)) filter = "all";

  const chips = el("div", "chips");
  chips.setAttribute("role", "group");
  chips.setAttribute("aria-label", "依分類篩選");
  const list = el("div");

  function draw() {
    chips.replaceChildren(...[["all", "全部"], ...cats.map((c) => [c, c + " " + counts.get(c)])].map(([key, label]) => {
      const b = button("chip" + (key === filter ? " on" : ""), label, () => {
        filter = key;
        const url = new URL(location.href);
        if (key === "all") url.searchParams.delete("c");
        else url.searchParams.set("c", key);
        history.replaceState(null, "", url);
        draw();
      });
      b.setAttribute("aria-pressed", String(key === filter));
      return b;
    }));

    list.replaceChildren();
    for (const day of days) {
      const shown = day.articles.filter((a) => filter === "all" || a.category === filter);
      if (!shown.length) continue;
      const section = el("section", "day");
      section.append(el("h2", null, day.date));
      for (const a of shown) section.append(articleCard(day.date, a));
      if (filter === "all" && day.reviews) {
        const card = link("", reviewUrl(day.date), "card review-card");
        card.append(el("span", "t", "🔁 複習 · " + day.reviews + " 個你標記過的字"));
        section.append(card);
      }
      if (filter === "all" && marked.get(day.date)) {
        section.append(link("📒 當天標記的 " + marked.get(day.date) + " 個字 →",
          "words.html?date=" + encodeURIComponent(day.date), "day-words"));
      }
      list.append(section);
    }
  }

  draw();
  main.replaceChildren(chips, list);
  restoreScroll();
}

// ---------- Settings ----------
//
// Grouped like the settings screens of reading and vocabulary apps: look,
// reading, read-aloud, notifications, sync account, offline storage, about.

// A row of mutually exclusive buttons (like an iOS segmented control).
function segmented(label, options, value, onChange) {
  const box = el("div", "seg");
  box.setAttribute("role", "radiogroup");
  box.setAttribute("aria-label", label);
  const draw = (current) => {
    box.replaceChildren(...options.map(([key, text]) => {
      const b = button("seg-btn" + (key === current ? " on" : ""), text, () => {
        draw(key);
        onChange(key);
      });
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(key === current));
      return b;
    }));
  };
  draw(value);
  return box;
}

function switchInput(label, checked, onChange) {
  const input = el("input", "switch");
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  input.setAttribute("aria-label", label);
  input.checked = checked;
  input.addEventListener("change", () => onChange(input.checked));
  return input;
}

// One settings row: title (and optional note) on the left, control on the right
// or underneath when `stack` is set.
function settingRow(title, note, control, stack) {
  const row = el("div", "set-row" + (stack ? " stack" : ""));
  const text = el("div", "set-text");
  text.append(el("span", "set-title", title));
  if (note) text.append(el("span", "set-note", note));
  row.append(text);
  if (control) row.append(control);
  return row;
}

function settingGroup(title, ...rows) {
  const g = el("section", "set-group");
  g.append(el("h2", "set-h", title));
  const box = el("div", "set-box");
  box.append(...rows.filter(Boolean));
  g.append(box);
  return g;
}

function formatBytes(n) {
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

async function renderSettings() {
  const main = document.getElementById("main");
  const prefs = loadPrefs();

  // Look
  const look = settingGroup("🎨 外觀",
    settingRow("主題", "「自動」跟著 iPhone 的淺色／深色設定", segmented("主題",
      [["auto", "自動"], ["light", "淺色"], ["dark", "深色"]], prefs.theme, (v) => savePrefs({ theme: v })), true),
    settingRow("文章字體大小", null, segmented("文章字體大小",
      [["s", "小"], ["m", "標準"], ["l", "大"], ["xl", "特大"]], prefs.textSize, (v) => savePrefs({ textSize: v })), true)
  );
  const sample = el("div", "set-sample body");
  sample.append(el("p", "en", "Voyager 1 is the first human-made object to travel one light-day from Earth."),
    el("p", "zh", "航海家1號是第一個距離地球一光日的人造物體。"));
  look.querySelector(".set-box").append(sample);

  // Reading
  const reading = settingGroup("📖 閱讀",
    settingRow("預設展開中文翻譯", "關閉時，每段要點「看翻譯」才會出現",
      switchInput("預設展開中文翻譯", prefs.showZh, (v) => savePrefs({ showZh: v })))
  );

  // Read aloud
  let speech = null;
  if (tts.supported) {
    const voiceSel = el("select", "word-select set-select");
    voiceSel.setAttribute("aria-label", "朗讀語音");
    const fillVoices = () => {
      const voices = speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang))
        .sort((a, b) => (/en[-_]US/i.test(b.lang) - /en[-_]US/i.test(a.lang)) || a.name.localeCompare(b.name));
      const auto = el("option", null, "自動選擇（美式英文）");
      auto.value = "";
      voiceSel.replaceChildren(auto, ...voices.map((v) => {
        const o = el("option", null, v.name + "（" + v.lang + "）");
        o.value = v.name;
        return o;
      }));
      voiceSel.value = voices.some((v) => v.name === loadPrefs().voice) ? loadPrefs().voice : "";
    };
    fillVoices();
    speechSynthesis.addEventListener("voiceschanged", fillVoices);
    voiceSel.addEventListener("change", () => {
      savePrefs({ voice: voiceSel.value });
      pickVoice();
      speakWord("Hello, this is your daily English news.");
    });

    speech = settingGroup("🔊 朗讀",
      settingRow("朗讀速度", null, segmented("朗讀速度",
        RATES.map((r) => [String(r), r.toFixed(1) + "×"]), String(tts.rate), (v) => {
          tts.rate = Number(v);
          try {
            localStorage.setItem(RATE_KEY, v);
          } catch (e) {}
        }), true),
      settingRow("語音", "iPhone 可在「設定 › 輔助使用 › 朗讀內容 › 聲音」下載更自然的英文語音", voiceSel, true),
      settingRow("試聽", null, button("btn", "▶ 播放", () => speakWord("Hello, this is your daily English news.")))
    );
  }

  // Notifications (planned)
  const notify = settingGroup("🔔 通知",
    settingRow("每日新文章通知", "即將推出：每天早上 8 點文章出來時通知你", el("span", "set-soon", "即將推出"))
  );

  // Sync account
  const account = settingGroup("☁️ 單字同步",
    settingRow("GitHub 連結", null, null)
  );
  const accountRow = account.querySelector(".set-row");
  function drawAccount() {
    const has = !!getToken();
    accountRow.querySelector(".set-note")?.remove();
    accountRow.querySelector(".btn")?.remove();
    accountRow.querySelector(".set-text").append(el("span", "set-note",
      has ? "✅ 這台裝置已連結，可以標記和刪除單字" : "尚未連結：只能瀏覽，不能標記單字"));
    accountRow.append(has
      ? button("btn", "移除金鑰", () => {
          if (confirm("要移除這台裝置上的金鑰嗎？")) {
            setToken("");
            drawAccount();
          }
        })
      : button("btn primary", "設定金鑰", async () => {
          if (await askToken()) drawAccount();
        }));
  }
  drawAccount();

  // Offline storage
  const storedNote = el("span", "set-note", "計算中…");
  async function drawStored() {
    if (!("caches" in window)) {
      storedNote.textContent = "這個瀏覽器不支援離線內容";
      return;
    }
    let days = 0;
    let size = 0;
    for (const name of await caches.keys()) {
      if (!name.startsWith("daily-english-")) continue;
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        if (/\/data\/\d{4}-\d{2}-\d{2}\.json$/.test(req.url)) days++;
        const res = await cache.match(req);
        size += res ? (await res.clone().blob()).size : 0;
      }
    }
    storedNote.textContent = "已存 " + days + " 天的文章 · 約 " + formatBytes(size);
  }
  drawStored();

  const download = button("btn", "下載最近 7 天", async () => {
    if (!navigator.onLine) return toast("離線中，連上網路後再下載");
    download.disabled = true;
    try {
      const days = (await loadJson("data/index.json")).slice(0, 7);
      let done = 0;
      for (const d of days) {
        await loadJson("data/" + d.date + ".json");
        toast("下載中… " + ++done + "/" + days.length);
      }
      await loadJson(MARKED_PATH).catch(() => {});
      toast("已下載最近 " + days.length + " 天，沒網路也能讀");
    } catch (e) {
      toast("下載失敗，請稍後再試");
    }
    download.disabled = false;
    drawStored();
  });
  const clear = button("btn danger-btn", "清除", async () => {
    if (!confirm("要清除這台裝置上存的離線內容嗎？有網路時會再自動存回來。")) return;
    for (const name of await caches.keys()) if (name.startsWith("daily-english-")) await caches.delete(name);
    toast("已清除離線內容");
    drawStored();
  });
  const offline = settingGroup("📥 離線內容",
    settingRow("已存的內容", null, null),
    settingRow("預先下載", "搭車前先下載，沒訊號時也能讀最近一週的文章與複習卡", download),
    settingRow("清除離線內容", "內容怪怪的或想釋放空間時使用", clear)
  );
  offline.querySelector(".set-text").append(storedNote);

  // About
  const update = button("btn", "檢查更新", async () => {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) await reg.update();
    } catch (e) {}
    location.reload();
  });
  const hintBtn = button("btn", "顯示", () => {
    try {
      localStorage.removeItem(INSTALL_HINT_KEY);
    } catch (e) {}
    location.href = "./";
  });
  const reset = button("btn danger-btn", "重設", () => {
    if (!confirm("要把外觀、閱讀和朗讀設定恢復成預設值嗎？（不會刪除單字或金鑰）")) return;
    try {
      localStorage.removeItem(PREFS_KEY);
      localStorage.removeItem(RATE_KEY);
    } catch (e) {}
    location.reload();
  });
  const repo = link("GitHub", "https://github.com/" + OWNER + "/" + REPO, "mini");
  repo.target = "_blank";
  repo.rel = "noopener";
  const about = settingGroup("ℹ️ 關於",
    settingRow("版本", APP_VERSION + (isStandalone() ? " · 主畫面 App" : " · 瀏覽器"), update),
    settingRow("加入主畫面教學", "再顯示一次首頁的安裝提示", hintBtn),
    settingRow("原始碼", "文章與單字都存在這個儲存庫", repo),
    settingRow("重設所有設定", null, reset)
  );

  const practice = typeof practiceSettingsGroup === "function" ? [practiceSettingsGroup()] : [];
  main.replaceChildren(look, reading, ...(speech ? [speech] : []), notify, account, ...practice, offline, about);
  restoreScroll();
}

// ---------- Article ----------

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ABBREVIATION = /\b(Mr|Mrs|Ms|Dr|St|Jr|Sr|vs|Inc|Co|Corp|Ltd|No|U\.S|U\.K|e\.g|i\.e)$/;

// Returns the sentence of `text` that contains `phrase`.
function sentenceAround(text, phrase) {
  const at = text.toLowerCase().indexOf(phrase.toLowerCase());
  if (at < 0) return "";
  const ends = /[.!?]["”’)]?\s+/g;
  let start = 0;
  let end = text.length;
  let m;
  while ((m = ends.exec(text))) {
    if (ABBREVIATION.test(text.slice(0, m.index))) continue;
    const next = m.index + m[0].length;
    if (next <= at) start = next;
    else {
      end = m.index + m[0].trimEnd().length;
      break;
    }
  }
  return text.slice(start, end).trim();
}

// Splits a paragraph into text and highlighted buttons. Each item is marked
// once, at its first appearance in the article.
function buildParagraph(text, items, used) {
  const p = el("p", "en");
  const hits = [];
  items.forEach((item, i) => {
    if (used.has(i)) return;
    const re = new RegExp("(^|[^A-Za-z])(" + escapeRegExp(item.match || item.word) + ")(?![A-Za-z])", "i");
    const m = re.exec(text);
    if (m) {
      const start = m.index + m[1].length;
      hits.push({ start, end: start + m[2].length, i });
    }
  });
  hits.sort((a, b) => a.start - b.start);

  let pos = 0;
  for (const h of hits) {
    if (h.start < pos) continue; // overlaps an earlier mark
    used.add(h.i);
    p.append(text.slice(pos, h.start));
    const b = button("vw" + (items[h.i].review ? " rv" : ""), text.slice(h.start, h.end));
    b.dataset.i = h.i;
    p.append(b);
    pos = h.end;
  }
  p.append(text.slice(pos));
  return p;
}

function setupPopover(items, ref) {
  const pop = document.getElementById("pop");
  let current = null;

  function hide() {
    pop.hidden = true;
    current = null;
  }

  document.addEventListener("click", (ev) => {
    if (ev.target.closest(".pop")) return;
    const b = ev.target.closest(".vw");
    if (!b || b === current) return hide();
    const item = items[Number(b.dataset.i)];
    const line = el("div", "pop-line");
    line.append(el("span", "w", item.word), el("span", "p", item.pos || ""));
    if (tts.supported) {
      const said = b.textContent;
      const again = button("pop-say", "🔊", () => speakWord(said));
      again.setAttribute("aria-label", "再念一次");
      line.append(again);
    }
    pop.replaceChildren(line, el("span", "z", item.zh));
    if (item.review) {
      pop.append(el("span", "pop-note", "🔁 你標記過的字"));
    } else {
      pop.append(button("pop-mark", "＋ 標記", () => {
        hide();
        markWord(item.word, item.example || "", ref);
      }));
    }
    pop.hidden = false;
    const r = b.getBoundingClientRect();
    const left = Math.max(16, Math.min(r.left, window.innerWidth - pop.offsetWidth - 16));
    pop.style.left = left + window.scrollX + "px";
    pop.style.top = r.bottom + window.scrollY + 6 + "px";
    current = b;
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") hide();
  });
  window.addEventListener("resize", hide);
}

// Shows a "mark" bar at the bottom of the screen while a word or short phrase
// in the article is selected (long-press on a phone, drag on a computer).
function setupSelectionMark(ref) {
  const bar = button("markbar");
  bar.hidden = true;
  document.body.append(bar);
  let pending = null;
  let hideTimer = null;

  document.addEventListener("selectionchange", () => {
    const sel = window.getSelection();
    const raw = sel ? sel.toString() : "";
    const text = raw.replace(/\s+/g, " ").trim().replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "");
    const node = sel && sel.anchorNode;
    const elNode = node && (node.nodeType === 1 ? node : node.parentElement);
    const para = elNode && elNode.closest(".body p.en");
    const valid = para && text && text.length <= 40 && text.split(" ").length <= 4 && /^[A-Za-z][A-Za-z' -]*$/.test(text);

    clearTimeout(hideTimer);
    if (!valid) {
      // Wait a moment, so tapping the bar (which clears the selection) still works.
      hideTimer = setTimeout(() => {
        bar.hidden = true;
        pending = null;
      }, 400);
      return;
    }
    pending = { text, context: sentenceAround(para.textContent, text) };
    bar.textContent = "＋ 標記「" + text + "」";
    bar.hidden = false;
  });

  bar.addEventListener("click", () => {
    if (!pending) return;
    const p = pending;
    pending = null;
    bar.hidden = true;
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    markWord(p.text, p.context, ref);
  });
}

// ---------- Read aloud (browser speech synthesis) ----------
//
// Each paragraph gets a speaker button, a position slider and a speed button.
// Text is spoken one sentence at a time (Chrome stops long utterances), with an
// American English voice. The sentence and word being spoken are highlighted
// with the CSS Custom Highlight API, so the paragraph's DOM is never touched.

const RATE_KEY = "de_tts_rate";
const RATES = [1, 0.8, 0.6];

const tts = {
  supported: "speechSynthesis" in window && typeof SpeechSynthesisUtterance === "function",
  voice: null,
  rate: 1,
  gen: 0, // bumped on every stop/start, so events from old utterances are ignored
  active: null, // the paragraph player that is speaking
  utter: null, // kept so Chrome doesn't garbage-collect it before onend fires
  boundaryWorks: false, // set once the voice reports word positions
  timer: null,
  clearTimer: null, // removes the highlight once the spoken word is over
};

try {
  const saved = Number(localStorage.getItem(RATE_KEY));
  if (RATES.includes(saved)) tts.rate = saved;
} catch (e) {}

function pickVoice() {
  const voices = speechSynthesis.getVoices();
  const us = voices.filter((v) => /^en[-_]US$/i.test(v.lang));
  const wanted = loadPrefs().voice;
  tts.voice =
    (wanted && voices.find((v) => v.name === wanted)) ||
    us.find((v) => /natural|neural|online/i.test(v.name)) ||
    us.find((v) => /google/i.test(v.name)) ||
    us.find((v) => /samantha|aria|jenny|ava|allison/i.test(v.name)) ||
    us.find((v) => v.localService) ||
    us[0] ||
    voices.find((v) => /^en/i.test(v.lang)) ||
    null;
}

if (tts.supported) {
  pickVoice();
  speechSynthesis.addEventListener("voiceschanged", pickVoice);
  window.addEventListener("pagehide", () => speechSynthesis.cancel());
}

// Some setups (e.g. Windows with only Chinese voices installed) have no English
// voice at all; the text would then be read with a Chinese accent.
let warnedNoVoice = false;
function warnIfNoVoice() {
  if (tts.voice || warnedNoVoice || !speechSynthesis.getVoices().length) return;
  warnedNoVoice = true;
  toast("這個瀏覽器找不到英文語音，建議改用 Chrome／Edge，或在系統設定安裝英文（美國）語音。");
}

function makeUtterance(text) {
  warnIfNoVoice();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US";
  if (tts.voice) u.voice = tts.voice;
  u.rate = tts.rate;
  return u;
}

// Splits text into sentences as [{start, end}] character offsets.
function splitSentences(text) {
  const out = [];
  const ends = /[.!?]["”’)]?\s+/g;
  let start = 0;
  let m;
  while ((m = ends.exec(text))) {
    if (ABBREVIATION.test(text.slice(0, m.index))) continue;
    out.push({ start, end: m.index + m[0].trimEnd().length });
    start = m.index + m[0].length;
  }
  if (start < text.trimEnd().length) out.push({ start, end: text.trimEnd().length });
  return out;
}

// Builds a DOM Range covering text offsets [from, to) inside element `root`.
function rangeFor(root, from, to) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let seen = 0;
  let started = false;
  let node;
  while ((node = walker.nextNode())) {
    const len = node.data.length;
    if (!started && from <= seen + len) {
      range.setStart(node, from - seen);
      started = true;
    }
    if (started && to <= seen + len) {
      range.setEnd(node, to - seen);
      return range;
    }
    seen += len;
  }
  return started ? range : null;
}

const canHighlight = typeof Highlight === "function" && window.CSS && CSS.highlights;

function highlight(name, root, from, to) {
  if (!canHighlight) return;
  const r = root && to > from ? rangeFor(root, from, to) : null;
  if (r) CSS.highlights.set(name, new Highlight(r));
  else CSS.highlights.delete(name);
}

function clearHighlights() {
  highlight("tts-sentence");
  highlight("tts-word");
}

function stopTimer() {
  clearInterval(tts.timer);
  tts.timer = null;
  clearTimeout(tts.clearTimer);
  tts.clearTimer = null;
}

// Rough time, in ms, the voice needs to say `chars` characters.
function speechMs(chars) {
  return (chars / (14 * tts.rate)) * 1000;
}

// Stops whatever is speaking. The paragraph keeps its position, so pressing its
// speaker again continues from there.
function stopSpeaking() {
  tts.gen++;
  stopTimer();
  if (tts.supported) speechSynthesis.cancel();
  const st = tts.active;
  tts.active = null;
  if (st) {
    st.playing = false;
    updatePlayer(st);
  }
  clearHighlights();
}

function setPos(st, pos) {
  st.pos = pos;
  if (!st.dragging) st.range.value = String(pos);
}

function updatePlayer(st) {
  st.btn.textContent = st.playing ? "⏸" : "🔊";
  st.btn.setAttribute("aria-label", st.playing ? "暫停朗讀" : "朗讀這段");
  st.btn.classList.toggle("on", st.playing);
}

// Speaks paragraph `st` starting at character offset `from`.
function speakFrom(st, from) {
  stopSpeaking();
  const gen = tts.gen;
  const { text, sents } = st;
  // Start at the beginning of the word under `from`.
  while (from > 0 && /\S/.test(text[from - 1])) from--;
  let i = sents.findIndex((s) => from < s.end);
  if (i < 0) {
    i = 0;
    from = 0;
  }

  tts.active = st;
  st.playing = true;
  updatePlayer(st);

  const next = () => {
    if (gen !== tts.gen) return;
    stopTimer();
    if (i >= sents.length) return finishPlayer(st);
    const s = sents[i];
    const start = Math.max(from, s.start);
    const u = makeUtterance(text.slice(start, s.end));
    let sawBoundary = false;

    u.onstart = () => {
      if (gen !== tts.gen) return;
      setPos(st, start);
      highlight("tts-sentence", st.p, s.start, s.end);
      highlight("tts-word");
      // Voices that don't report word positions: move the slider by an estimate.
      if (!tts.boundaryWorks) {
        const t0 = Date.now();
        const total = speechMs(s.end - start);
        tts.timer = setInterval(() => {
          if (gen !== tts.gen || sawBoundary) return clearInterval(tts.timer);
          const ms = Date.now() - t0;
          setPos(st, Math.min(s.end - 1, start + Math.round(((s.end - start) * ms) / total)));
          // Some voices report the end late; drop the highlight once it should be over.
          if (ms > total * 1.2 + 400) {
            stopTimer();
            clearHighlights();
          }
        }, 150);
      }
    };
    u.onboundary = (e) => {
      if (gen !== tts.gen || (e.name && e.name !== "word")) return;
      sawBoundary = true;
      tts.boundaryWorks = true;
      const at = start + e.charIndex;
      let len = e.charLength;
      if (!len) {
        const m = /^[\w'’-]+/.exec(text.slice(at));
        len = m ? m[0].length : 0;
      }
      setPos(st, at);
      highlight("tts-word", st.p, at, at + len);
      // Remove the word highlight when the word should be over, so it never
      // lingers. After the last word the sentence highlight goes too, because
      // some voices fire the end event well after the audio stops.
      const last = !/[A-Za-z0-9]/.test(text.slice(at + len, s.end));
      clearTimeout(tts.clearTimer);
      tts.clearTimer = setTimeout(() => {
        if (gen !== tts.gen) return;
        highlight("tts-word");
        if (last) highlight("tts-sentence");
      }, speechMs(len + 1) + (last ? 250 : 400));
    };
    u.onend = () => {
      if (gen !== tts.gen) return;
      clearHighlights();
      i++;
      next();
    };
    u.onerror = (e) => {
      if (gen !== tts.gen || e.error === "interrupted" || e.error === "canceled") return;
      i++;
      next();
    };
    tts.utter = u;
    speechSynthesis.speak(u);
  };
  next();
}

function finishPlayer(st) {
  stopTimer();
  tts.active = null;
  st.playing = false;
  setPos(st, 0);
  updatePlayer(st);
  clearHighlights();
}

// Speaks a single word or phrase (used when a highlighted word is tapped).
function speakWord(word) {
  if (!tts.supported) return;
  stopSpeaking();
  highlight("tts-word");
  tts.utter = makeUtterance(word);
  speechSynthesis.speak(tts.utter);
}

// A small speaker button that reads `word` aloud (nothing if speech is unavailable).
function sayButton(word) {
  if (!tts.supported) return "";
  const b = button("say", "🔊", () => speakWord(word));
  b.setAttribute("aria-label", "朗讀 " + word);
  return b;
}

function rateLabel() {
  return tts.rate.toFixed(1) + "×";
}

// The speaker / slider / speed controls for one paragraph.
function buildPlayer(p, text) {
  const st = { p, text, sents: splitSentences(text), pos: 0, playing: false, dragging: false };

  st.btn = button("tts-btn", "🔊", () => {
    if (st.playing) stopSpeaking();
    else speakFrom(st, st.pos);
  });

  st.range = el("input", "tts-range");
  st.range.type = "range";
  st.range.min = "0";
  st.range.max = String(text.length);
  st.range.step = "1";
  st.range.value = "0";
  st.range.setAttribute("aria-label", "朗讀位置");
  st.range.addEventListener("input", () => {
    st.dragging = true;
    const pos = Number(st.range.value);
    const s = st.sents.find((x) => pos < x.end);
    if (s) highlight("tts-sentence", p, s.start, s.end);
  });
  st.range.addEventListener("change", () => {
    st.dragging = false;
    const pos = Number(st.range.value);
    if (st.playing) speakFrom(st, pos);
    else {
      st.pos = pos;
      clearHighlights();
    }
  });

  const rate = button("tts-rate", rateLabel(), () => {
    tts.rate = RATES[(RATES.indexOf(tts.rate) + 1) % RATES.length];
    try {
      localStorage.setItem(RATE_KEY, String(tts.rate));
    } catch (e) {}
    document.querySelectorAll(".tts-rate").forEach((b) => (b.textContent = rateLabel()));
    if (tts.active) speakFrom(tts.active, tts.active.pos);
  });
  rate.setAttribute("aria-label", "朗讀速度");

  updatePlayer(st);
  const row = el("div", "tts");
  row.append(st.btn, st.range, rate);
  return row;
}

async function renderArticle() {
  const main = document.getElementById("main");
  const params = new URLSearchParams(location.search);
  const date = params.get("d") || "";
  const n = Number(params.get("n") || 1);
  if (!/^[\w-]+$/.test(date)) return showError(main, "找不到這篇文章。");

  let day;
  try {
    day = await loadJson("data/" + date + ".json");
  } catch (e) {
    return showError(main, "找不到這篇文章。");
  }
  const a = day.articles[n - 1];
  if (!a) return showError(main, "找不到這篇文章。");
  const ref = date + "#" + n;

  document.title = a.title + " · Daily English News";
  document.getElementById("date").textContent = day.date;

  const reviewWords = (a.review || []).filter((r) => r.kind === "review");
  const items = a.vocab.concat(reviewWords.map((r) => ({ ...r, review: true })));

  const meta = el("div", "meta");
  meta.append(badge(a.level), el("span", null, a.category));
  if (a.story_date) meta.append(el("span", null, "News date: " + a.story_date));

  const zh = Array.isArray(a.paragraphs_zh) ? a.paragraphs_zh : [];
  const body = el("div", "body");
  const used = new Set();
  const opened = openState();
  a.paragraphs.forEach((para, i) => {
    const block = el("div", "para");
    const p = buildParagraph(para, items, used);
    block.append(p);
    if (tts.supported) block.append(buildPlayer(p, para));
    if (zh[i]) {
      const t = el("p", "zh", zh[i]);
      t.hidden = "zh" + i in opened ? !opened["zh" + i] : !loadPrefs().showZh;
      const label = () => {
        toggle.textContent = t.hidden ? "看翻譯" : "收起翻譯";
        toggle.setAttribute("aria-expanded", String(!t.hidden));
      };
      const toggle = button("tbtn", "", () => {
        t.hidden = !t.hidden;
        label();
        setOpen("zh" + i, !t.hidden);
      });
      label();
      block.append(toggle, t);
    }
    body.append(block);
  });

  const sources = el("p", "sources", "Sources: ");
  a.sources.forEach((s, i) => {
    if (i) sources.append(" · ");
    const link = el("a", null, s.name);
    if (/^https?:\/\//.test(s.url)) link.href = s.url;
    link.target = "_blank";
    link.rel = "noopener";
    sources.append(link);
  });

  const list = el("ul", "vocab");
  for (const v of a.vocab) {
    const li = document.createElement("li");
    const head = el("div", "head");
    head.append(el("span", "w", v.word), sayButton(v.word), el("span", "p", v.pos), el("span", "z", v.zh));
    head.append(button("mini", "＋ 標記", () => markWord(v.word, v.example || "", ref)));
    li.append(head);
    if (v.example) li.append(el("p", "e", v.example));
    list.append(li);
  }

  const parts = [
    meta,
    el("h1", null, a.title),
    ...(a.title_zh ? [el("p", "title-zh", a.title_zh)] : []),
    el("p", "hint", "點標示的字看中文；長按（或選取）任何字可以加入單字本。"),
    body,
    sources,
    el("h2", null, "📚 Vocabulary"),
    list,
  ];

  if (reviewWords.length) {
    const rlist = el("ul", "vocab review");
    for (const r of reviewWords) {
      const li = document.createElement("li");
      const head = el("div", "head");
      head.append(el("span", "w", r.word), sayButton(r.word), el("span", "z", r.zh));
      li.append(head);
      rlist.append(li);
    }
    parts.push(el("h2", null, "🔁 複習：你標記過的字"), rlist);
  }
  if ((day.review_cards || []).length) {
    parts.push(link("🔁 今日複習卡還有 " + day.review_cards.length + " 個字 →", reviewUrl(date), "card review-card"));
  }

  const pager = el("nav", "pager");
  const prev = day.articles[n - 2] ? el("a", null, "← Previous article") : el("span");
  const next = day.articles[n] ? el("a", null, "Next article →") : el("span");
  if (prev.tagName === "A") prev.href = articleUrl(date, n - 1);
  if (next.tagName === "A") next.href = articleUrl(date, n + 1);
  pager.append(prev, next);
  parts.push(pager);

  main.replaceChildren(...parts);
  restoreScroll();
  setupPopover(items, ref);
  setupSelectionMark(ref);
}

// ---------- Daily review ----------

// Puts `word` in bold inside `sentence` (first match only).
function emphasize(sentence, word) {
  const p = el("p", "e");
  const re = new RegExp("(^|[^A-Za-z])(" + escapeRegExp(word) + ")(?![A-Za-z])", "i");
  const m = re.exec(sentence);
  if (!m) {
    p.textContent = sentence;
    return p;
  }
  const start = m.index + m[1].length;
  p.append(sentence.slice(0, start), el("strong", null, m[2]), sentence.slice(start + m[2].length));
  return p;
}

async function renderReview() {
  const main = document.getElementById("main");
  let date = new URLSearchParams(location.search).get("d") || "";
  // Opened from the tab bar: show the newest issue's review.
  if (!date) {
    try {
      date = ((await loadJsonQuick("data/index.json"))[0] || {}).date || "";
    } catch (e) {}
    // Put the day in the address, so remembered open cards belong to it.
    if (/^[\w-]+$/.test(date)) history.replaceState(null, "", "review.html?d=" + encodeURIComponent(date));
  }
  if (!/^[\w-]+$/.test(date)) return showError(main, "找不到這一天的複習。");
  let day;
  try {
    day = await loadJson("data/" + date + ".json");
  } catch (e) {
    return showError(main, "找不到這一天的複習。");
  }
  document.getElementById("date").textContent = day.date;
  document.title = "Review " + day.date + " · Daily English News";

  const parts = [];
  const inArticles = [];
  day.articles.forEach((a, i) => {
    for (const r of a.review || []) if (r.kind === "review") inArticles.push({ ...r, n: i + 1 });
  });
  const cards = day.review_cards || [];
  if (!inArticles.length && !cards.length) return showError(main, "這一天沒有要複習的字。");

  if (inArticles.length) {
    parts.push(el("h2", null, "📰 寫進文章裡的（" + inArticles.length + "）"));
    const list = el("ul", "vocab review");
    for (const r of inArticles) {
      const li = document.createElement("li");
      const head = el("div", "head");
      head.append(el("span", "w", r.word), sayButton(r.word), el("span", "z", r.zh));
      head.append(link("第 " + r.n + " 篇 →", articleFrom(articleUrl(day.date, r.n), "review"), "mini"));
      li.append(head);
      list.append(li);
    }
    parts.push(list);
  }

  if (cards.length) {
    parts.push(el("h2", null, "🃏 複習卡（" + cards.length + "）"));
    const list = el("ul", "vocab cards");
    const opened = openState();
    cards.forEach((c, ci) => {
      const li = el("li", "flip");
      const head = el("div", "head");
      head.append(el("span", "w", c.word), sayButton(c.word), el("span", "p", c.pos || ""));
      const back = el("div", "back");
      back.hidden = !opened["card" + ci];
      back.append(el("p", "z", c.zh), el("p", "e-zh", c.example_zh));
      if (c.context) {
        const orig = el("p", "orig", "你標記時的句子：" + c.context);
        const url = wordRefUrl(c.source, "review");
        if (url) orig.append(" ", link("原文", url));
        back.append(orig);
      }
      const toggle = button("tbtn", "看中文", () => {
        back.hidden = !back.hidden;
        label();
        setOpen("card" + ci, !back.hidden);
      });
      const label = () => {
        toggle.textContent = back.hidden ? "看中文" : "收起";
        toggle.setAttribute("aria-expanded", String(!back.hidden));
      };
      label();
      li.append(head, emphasize(c.example, c.match || c.word), toggle, back);
      list.append(li);
    });
    parts.push(list);
  }
  main.replaceChildren(...parts);
  restoreScroll();
}

// ---------- My words ----------

// Word bookkeeping, kept in step with tools/review.py:
// - marks: later marks of the same word in other articles ({marked_at, context, article});
// - cycle_start: the day the current review round began (marking again restarts it).
function markRefs(w) {
  return [...new Set([w.article, ...(w.marks || []).map((m) => m.article)].filter(Boolean))];
}

function markDates(w) {
  return [...new Set([w.marked_at, ...(w.marks || []).map((m) => m.marked_at)])];
}

function timesMarked(w) {
  return Math.max(1, markRefs(w).length);
}

function cycleStart(w) {
  return w.cycle_start || w.marked_at;
}

function cycleReviews(w) {
  const start = cycleStart(w);
  return (w.reviews || []).filter((d) => d > start).length;
}

// Rare (one-star) words are only kept, unless they were marked again.
function isKept(w) {
  return w.priority === 1 && timesMarked(w) < 2;
}

function reviewStatus(w) {
  const done = cycleReviews(w);
  if (isKept(w)) return "較少見的字，只收在單字本，不排入複習";
  if (done >= SCHEDULE.length) return "已完成 3 次複習，之後會不定期出現";
  const next = addDays(cycleStart(w), SCHEDULE[done]);
  if (next < studyDay()) return "已複習 " + done + "/3 · 排隊中，近期會排入";
  return "已複習 " + done + "/3 · 下次約 " + next;
}

function stars(priority) {
  return "★★★".slice(0, priority) + "☆☆☆".slice(0, 3 - priority);
}

function wordRefUrl(ref, from) {
  const m = /^([\w-]+)#(\d+)$/.exec(ref || "");
  if (!m) return null;
  return from ? articleFrom(articleUrl(m[1], m[2]), from) : articleUrl(m[1], m[2]);
}

// The id starts with Date.now() in base 36, so it records the exact moment a
// word was marked; marked_at alone only has the day.
function markedTime(w) {
  const t = parseInt(String(w.id || "").slice(0, 8), 36);
  return t > 1e12 && t < 4e12 ? t : 0;
}

// Sort group for review order: words still in the schedule first, then finished
// ones, then words that are only kept.
function reviewGroup(w) {
  if (isKept(w)) return 2;
  return cycleReviews(w) >= SCHEDULE.length ? 1 : 0;
}

// A word marked in the last 20 minutes without a meaning is still with the
// translate workflow; after that it waits for the morning routine.
function isTranslating(w) {
  return !w.zh && Date.now() - markedTime(w) < 20 * 60 * 1000;
}

function nextReview(w) {
  return addDays(cycleStart(w), SCHEDULE[cycleReviews(w)]);
}

const SORTS = {
  time: { label: "加入時間", dir: "desc", names: { desc: "新→舊", asc: "舊→新" } },
  alpha: { label: "字首字母", dir: "asc", names: { asc: "A→Z", desc: "Z→A" } },
  review: { label: "複習進度", dir: "asc", names: { asc: "近→遠", desc: "遠→近" } },
};
const SORT_KEY = "de_words_sort";

function loadSortPref() {
  try {
    const p = JSON.parse(localStorage.getItem(SORT_KEY) || "null");
    if (p && SORTS[p.sort] && (p.dir === "asc" || p.dir === "desc")) return p;
  } catch (e) {}
  return { sort: "time", dir: "desc" };
}

function saveSortPref(sort, dir) {
  try {
    localStorage.setItem(SORT_KEY, JSON.stringify({ sort, dir }));
  } catch (e) {}
}

function sortWords(words, sort, dir) {
  const sign = dir === "asc" ? 1 : -1;
  const byTime = (a, b) => (a.marked_at || "").localeCompare(b.marked_at || "")
    || markedTime(a) - markedTime(b) || a._order - b._order;
  const cmp = {
    time: (a, b) => sign * byTime(a, b),
    alpha: (a, b) => sign * (a.base || a.word).localeCompare(b.base || b.word, "en", { sensitivity: "base" }),
    review: (a, b) => {
      const g = reviewGroup(a) - reviewGroup(b);
      if (g) return g;
      if (reviewGroup(a) === 0) {
        const d = nextReview(a).localeCompare(nextReview(b));
        if (d) return sign * d;
      }
      return -byTime(a, b);
    },
  }[sort];
  return words.slice().sort(cmp);
}

function matchesQuery(w, q) {
  if (!q) return true;
  return [w.word, w.base, w.zh].some((s) => s && s.toLowerCase().includes(q));
}

async function renderWords() {
  const main = document.getElementById("main");
  const tokenBox = document.getElementById("token");
  const pref = loadSortPref();
  const state = {
    date: new URLSearchParams(location.search).get("date") || "all",
    sort: pref.sort,
    dir: pref.dir,
    q: navLoad().wordsQ || "",
  };
  let words = [];

  // Controls are built once and kept across reloads, so deleting a word keeps
  // the current filter, sort and search text.
  const tools = el("div", "word-tools");
  tools.hidden = true;
  const search = el("input", "word-search");
  search.type = "search";
  search.placeholder = "🔍 搜尋英文或中文…";
  search.setAttribute("aria-label", "搜尋單字");
  search.value = state.q;
  search.addEventListener("input", () => {
    state.q = search.value.trim().toLowerCase();
    navUpdate((n) => (n.wordsQ = state.q));
    draw();
  });
  const dateSel = el("select", "word-select");
  dateSel.setAttribute("aria-label", "選擇日期");
  dateSel.addEventListener("change", () => setDate(dateSel.value));
  const sortSel = el("select", "word-select");
  sortSel.setAttribute("aria-label", "排序方式");
  for (const [key, s] of Object.entries(SORTS)) {
    const o = el("option", null, s.label);
    o.value = key;
    sortSel.append(o);
  }
  sortSel.addEventListener("change", () => {
    state.sort = sortSel.value;
    state.dir = SORTS[state.sort].dir;
    saveSortPref(state.sort, state.dir);
    draw();
  });
  const dirBtn = button("word-dir", "", () => {
    state.dir = state.dir === "asc" ? "desc" : "asc";
    saveSortPref(state.sort, state.dir);
    draw();
  });
  dirBtn.setAttribute("aria-label", "切換排序方向");
  const row = el("div", "word-tools-row");
  row.append(dateSel, sortSel, dirBtn);
  tools.append(search, row);
  main.before(tools);

  function setDate(date) {
    state.date = date;
    const url = new URL(location.href);
    if (date === "all") url.searchParams.delete("date");
    else url.searchParams.set("date", date);
    history.replaceState(null, "", url);
    draw();
  }

  function renderTokenBox() {
    const has = !!getToken();
    tokenBox.replaceChildren(
      el("span", null, has ? "這台裝置已連結 GitHub。" : "這台裝置尚未連結 GitHub，只能瀏覽，不能標記或刪除。"),
      has
        ? button("btn", "移除金鑰", () => {
            if (confirm("要移除這台裝置上的金鑰嗎？")) {
              setToken("");
              renderTokenBox();
            }
          })
        : button("btn primary", "設定金鑰", async () => {
            if (await askToken()) load();
          })
    );
  }

  function fillDates() {
    const counts = new Map();
    for (const w of words) for (const d of markDates(w)) counts.set(d, (counts.get(d) || 0) + 1);
    const dates = [...counts.keys()].sort().reverse();
    const all = el("option", null, "全部日期（" + words.length + " 字）");
    all.value = "all";
    dateSel.replaceChildren(all, ...dates.map((d) => {
      const o = el("option", null, d + "（" + counts.get(d) + " 字）");
      o.value = d;
      return o;
    }));
    if (state.date !== "all" && !counts.has(state.date)) setDate("all");
  }

  function wordItem(w) {
    const li = document.createElement("li");
    const head = el("div", "head");
    head.append(el("span", "w", w.base || w.word), sayButton(w.base || w.word));
    if (w.pos) head.append(el("span", "p", w.pos));
    head.append(el("span", w.zh ? "z" : "z pending", w.zh || (isTranslating(w) ? "翻譯中…" : "明早補上翻譯")));
    if (w.priority) {
      const s = el("span", "stars", stars(w.priority));
      s.title = "重要度 " + w.priority + "/3（依多益與一般常用程度自動評估）";
      head.append(s);
    }
    const times = timesMarked(w);
    if (times > 1) {
      const t = el("span", "times", "標記 " + times + " 次");
      t.title = "在不同文章標記過 " + times + " 次，複習時優先安排";
      head.append(t);
    }
    li.append(head);
    if (w.context) li.append(el("p", "e", w.context));
    for (const m of w.marks || []) {
      const again = el("p", "e again");
      again.append(el("span", "again-date", "再次遇到 " + m.marked_at + "："), m.context || "");
      const url = wordRefUrl(m.article, "words");
      if (url) again.append(" ", link("原文", url));
      li.append(again);
    }
    const foot = el("div", "word-foot");
    foot.append(el("span", null, "標記於 " + w.marked_at + " · " + reviewStatus(w)));
    const url = wordRefUrl(w.article, "words");
    if (url) foot.append(link("原文", url));
    if (getToken()) {
      foot.append(button("mini danger", "刪除", async () => {
        if (!confirm("要從單字本刪除「" + w.word + "」嗎？")) return;
        toast("刪除中…");
        try {
          await updateMarked((d) => {
            const before = d.words.length;
            d.words = d.words.filter((x) => x.id !== w.id);
            if (d.words.length === before) return false;
          }, "Remove word: " + w.word);
          toast("已刪除「" + w.word + "」");
          load();
        } catch (e) {
          toast(e instanceof AuthError ? "金鑰已失效，請重新設定" : "刪除失敗，請稍後再試");
        }
      }));
    }
    li.append(foot);
    return li;
  }

  function draw() {
    dateSel.value = state.date;
    sortSel.value = state.sort;
    dirBtn.textContent = SORTS[state.sort].names[state.dir];

    const shown = sortWords(
      words.filter((w) => (state.date === "all" || markDates(w).includes(state.date)) && matchesQuery(w, state.q)),
      state.sort, state.dir);

    const kept = words.filter(isKept).length;
    const learning = words.filter((w) => !isKept(w) && cycleReviews(w) < SCHEDULE.length).length;
    const filtered = state.date !== "all" || state.q;
    main.replaceChildren(el("p", "summary", (filtered ? "顯示 " + shown.length + " / " : "") + "共 " + words.length
      + " 個字 · 複習中 " + learning + " · 已完成 " + (words.length - learning - kept) + " · 只收藏 " + kept));

    if (!shown.length) {
      const empty = el("div", "empty");
      empty.append(el("p", null, "沒有符合的字。"), button("btn", "清除篩選", () => {
        search.value = "";
        state.q = "";
        navUpdate((n) => delete n.wordsQ);
        setDate("all");
      }));
      main.append(empty);
      return;
    }

    if (state.date === "all" && state.sort === "time") {
      const counts = new Map();
      for (const w of shown) counts.set(w.marked_at, (counts.get(w.marked_at) || 0) + 1);
      let list = null;
      let day = null;
      for (const w of shown) {
        if (w.marked_at !== day) {
          day = w.marked_at;
          main.append(el("h2", "word-group", day + " · " + counts.get(day) + " 字"));
          list = el("ul", "vocab words");
          main.append(list);
        }
        list.append(wordItem(w));
      }
    } else {
      const list = el("ul", "vocab words");
      for (const w of shown) list.append(wordItem(w));
      main.append(list);
    }
  }

  // Shows the copy kept on the device at once, then reads the fresh list and
  // redraws (keeping the scroll position) only if it changed.
  async function load() {
    renderTokenBox();
    const kept = cachedMarked();
    const shown = kept ? JSON.stringify(kept) : null;
    if (kept) show(kept);
    let data;
    try {
      ({ data } = await readMarked(true));
    } catch (e) {
      if (e instanceof AuthError) {
        setToken("");
        renderTokenBox();
        if (!shown) showError(main, "金鑰已失效，請重新設定。");
        else toast("金鑰已失效，請到設定重新設定");
        return;
      }
      if (!shown) showError(main, "無法載入單字本。");
      return;
    }
    if (JSON.stringify(data) !== shown) {
      const y = window.scrollY;
      show(data);
      if (shown) window.scrollTo(0, y);
    }
    schedulePoll();
  }

  function show(data) {
    setWords(data);
    if (!words.length) {
      tools.hidden = true;
      return showError(main, "還沒有標記任何字。在文章裡長按一個字就能加進來。");
    }
    tools.hidden = false;
    fillDates();
    draw();
    if (!scrollReady) restoreScroll();
  }

  function setWords(data) {
    words = (data.words || []).map((w, i) => ({ ...w, _order: i }));
  }

  // While a just-marked word is being translated, check every 20 seconds and
  // redraw (keeping the scroll position) once a meaning arrives.
  let pollTimer = null;
  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!getToken() || !words.some(isTranslating)) return;
    pollTimer = setTimeout(async () => {
      try {
        const waiting = new Set(words.filter(isTranslating).map((w) => w.id));
        const { data } = await readMarked();
        const arrived = (data.words || []).some((w) => waiting.has(w.id) && w.zh);
        if (arrived || (data.words || []).length !== words.length) {
          const y = window.scrollY;
          setWords(data);
          fillDates();
          draw();
          window.scrollTo(0, y);
        }
      } catch (e) {}
      schedulePoll();
    }, 20000);
  }

  load();
}

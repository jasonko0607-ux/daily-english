// Reader preferences (kept per device in localStorage). Loaded in <head>, before
// the page is drawn, so the chosen theme and text size apply without a flash.

const PREFS_KEY = "de_prefs";
const PREF_DEFAULTS = {
  theme: "auto", // auto | light | dark
  textSize: "m", // s | m | l | xl
  showZh: false, // open every paragraph's translation by default
  voice: "", // name of the preferred English voice; "" picks one automatically
};

function loadPrefs() {
  try {
    return { ...PREF_DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") };
  } catch (e) {
    return { ...PREF_DEFAULTS };
  }
}

function savePrefs(change) {
  const prefs = { ...loadPrefs(), ...change };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch (e) {}
  applyPrefs(prefs);
  return prefs;
}

function applyPrefs(prefs = loadPrefs()) {
  const root = document.documentElement;
  if (prefs.theme === "light" || prefs.theme === "dark") root.dataset.theme = prefs.theme;
  else delete root.dataset.theme;
  root.dataset.text = prefs.textSize;

  // Keep the iPhone status bar color in step with a forced theme.
  const colors = { light: "#faf8f4", dark: "#15171a" };
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    if (!m.dataset.media) m.dataset.media = m.getAttribute("media") || "";
    if (colors[prefs.theme]) {
      m.removeAttribute("media");
      m.content = colors[prefs.theme];
    } else {
      m.setAttribute("media", m.dataset.media);
      m.content = /dark/.test(m.dataset.media) ? colors.dark : colors.light;
    }
  });
}

applyPrefs();

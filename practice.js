// Daily conversation practice, shown on the home page.
//
// The morning routine writes three prompts into data/DATE.json ("practice").
// The reader answers each in English; Gemini (called straight from the
// browser with a key the reader pastes once per device, kept in localStorage)
// helps with "how do I say ..." questions, keeps the conversation going and
// grades the answers. Nothing is saved to the repository: a conversation in
// progress is kept in sessionStorage only, so it survives switching tabs but
// not closing the app.
//
// Loaded after app.js, whose helpers (el, button, toast, sayButton, ...) it uses.

const GEMINI_KEY = "de_gemini_key";
const GEMINI_MODEL_KEY = "de_gemini_model";
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/";
// Free-tier text models, best first. If none is offered to the key, the
// newest plain "gemini-X-flash" model in the key's model list is used.
const GEMINI_PREFER = [
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-4-hydrogen",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite",
];
const GEMINI_TIMEOUT_MS = 60000;
const PRACTICE_FOLLOWUPS = 3; // questions the AI asks after "繼續聊下去" (each answer is graded)
const PRACTICE_STATE = "de_practice";
const CJK_RE = /[㐀-鿿]/;

// ---------- Gemini ----------

class GeminiError extends Error {
  constructor(message, kind, detail) {
    super(message);
    this.kind = kind; // "key" | "denied" | "quota" | "model" | "bad" | "busy" | "network" | "answer"
    this.detail = detail || ""; // Google's own status and message, shown in small print
  }
}

const GEMINI_MODELS_KEY = "de_gemini_models"; // the key's usable models, best first
// Errors after which the same request is tried on the next model.
const GEMINI_FALLBACK = ["busy", "quota", "model", "bad"];
const GEMINI_MAX_MODELS = 4;

function getGeminiKey() {
  try {
    return localStorage.getItem(GEMINI_KEY) || "";
  } catch (e) {
    return "";
  }
}

// Saves the key with its ranked model list (the first is used); no key clears all three.
function setGeminiKey(key, models) {
  try {
    if (key) {
      localStorage.setItem(GEMINI_KEY, key);
      localStorage.setItem(GEMINI_MODELS_KEY, JSON.stringify(models || []));
      localStorage.setItem(GEMINI_MODEL_KEY, (models || [])[0] || "");
    } else {
      localStorage.removeItem(GEMINI_KEY);
      localStorage.removeItem(GEMINI_MODELS_KEY);
      localStorage.removeItem(GEMINI_MODEL_KEY);
    }
    return true;
  } catch (e) {
    return false;
  }
}

function getGeminiModel() {
  try {
    return localStorage.getItem(GEMINI_MODEL_KEY) || "";
  } catch (e) {
    return "";
  }
}

function setGeminiModel(model) {
  try {
    localStorage.setItem(GEMINI_MODEL_KEY, model);
  } catch (e) {}
}

function getGeminiModels() {
  try {
    const list = JSON.parse(localStorage.getItem(GEMINI_MODELS_KEY) || "[]");
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

async function geminiFetch(path, key, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GEMINI_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(GEMINI_BASE + path, {
      method: body ? "POST" : "GET",
      headers: { "x-goog-api-key": key, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e.name === "AbortError") throw new GeminiError("Gemini 太久沒有回應", "busy", "timeout");
    throw new GeminiError(navigator.onLine ? "連不上 Gemini，請稍後再試" : "離線中，連上網路後再試", "network");
  } finally {
    clearTimeout(timer);
  }
  if (res.ok) return res.json();
  let info = {};
  try {
    info = (await res.json()).error || {};
  } catch (e) {}
  const detail = (res.status + " " + (info.status || "") + (info.message ? "：" + info.message : "")).trim().slice(0, 220);
  const all = JSON.stringify(info);
  if (res.status === 401 || /API_KEY_INVALID|API key not valid|API key expired/i.test(all)) {
    throw new GeminiError("Gemini 金鑰無效，請到設定重新貼上", "key", detail);
  }
  if (res.status === 403) throw new GeminiError("Gemini 拒絕了這個請求", "denied", detail);
  if (res.status === 429) throw new GeminiError("Gemini 免費額度暫時用完了，過一會兒（或明天）再試", "quota", detail);
  if (res.status === 404) throw new GeminiError("這個 Gemini 模型無法使用", "model", detail);
  if (res.status >= 500) throw new GeminiError("Gemini 忙碌中，請稍後再試", "busy", detail);
  throw new GeminiError("Gemini 不接受這個請求", "bad", detail);
}

// The text models this key may call, without the "models/" prefix.
async function geminiModels(key) {
  const data = await geminiFetch("models?pageSize=1000", key);
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => String(m.name).replace(/^models\//, ""));
}

function versionOf(name) {
  return (name.match(/\d+(\.\d+)?/) || ["0"])[0].split(".").map(Number);
}

// Usable text models, best first: the preferred list, then other stable
// Flash models, newest first (plain Flash before Lite).
function rankGeminiModels(names) {
  const usable = names.filter((n) => /^gemini-/.test(n) && !/image|tts|live|audio|embed|native|computer|robotics/.test(n));
  const preferred = GEMINI_PREFER.filter((p) => usable.includes(p));
  const flash = usable.filter((n) => !preferred.includes(n) && /flash/.test(n) && !/preview|exp/.test(n)).sort((a, b) => {
    const [a1, a2 = 0] = versionOf(a);
    const [b1, b2 = 0] = versionOf(b);
    return b1 - a1 || b2 - a2 || a.length - b.length;
  });
  return [...preferred, ...flash];
}

async function chooseGeminiModels(key) {
  const models = rankGeminiModels(await geminiModels(key));
  if (!models.length) throw new GeminiError("這組金鑰找不到可用的 Gemini 文字模型", "model");
  return models;
}

function readGemini(data, json) {
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("").trim();
  if (!text) {
    const why = data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || "";
    throw new GeminiError("Gemini 沒有回答，請再試一次", "answer", why);
  }
  if (!json) return text;
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch (e) {
    throw new GeminiError("Gemini 的回答格式不對，請再試一次", "answer", text.slice(0, 120));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One request: a system prompt and one user message. With json, the reply is
// parsed as JSON. The current model is tried first (a busy one twice); when
// it is busy, out of quota, retired or refuses the request, the next model
// in the key's list is tried, and the one that answers becomes the current
// model. The error thrown at the end names every model tried.
async function gemini(system, user, json) {
  const key = getGeminiKey();
  if (!key) throw new GeminiError("還沒設定 Gemini 金鑰", "key");
  let models = getGeminiModels();
  if (!models.length) {
    models = await chooseGeminiModels(key);
    setGeminiKey(key, models);
  }
  const current = getGeminiModel();
  const order = [current, ...models.filter((m) => m !== current)].filter(Boolean).slice(0, GEMINI_MAX_MODELS);
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: user }] }],
    generationConfig: json ? { responseMimeType: "application/json" } : {},
  };
  const tried = [];
  let last;
  for (const model of order) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await geminiFetch("models/" + encodeURIComponent(model) + ":generateContent", key, body);
        const result = readGemini(data, json);
        if (model !== current) setGeminiModel(model);
        return result;
      } catch (e) {
        last = e;
        if (e.kind === "busy" && attempt === 0) {
          await sleep(1500);
          continue;
        }
        break;
      }
    }
    tried.push(model + "：" + (last.detail || last.kind));
    if (!GEMINI_FALLBACK.includes(last.kind)) break;
  }
  if (last.kind === "model") setGeminiKey(key, []); // the list is stale: fetch it again next time
  if (tried.length > 1) last.message = last.message.replace(/，請稍後再試$/, "") + "（試了 " + tried.length + " 個模型）";
  last.detail = tried.join("\n");
  throw last;
}

// Asks for the Gemini key in a dialog. Resolves true once a working key is saved.
function askGeminiKey() {
  return new Promise((resolve) => {
    const overlay = el("div", "modal");
    const box = el("div", "modal-box");
    const input = el("input", "modal-input");
    input.type = "password";
    input.placeholder = "AIza…";
    input.autocomplete = "off";
    const status = el("p", "modal-status");
    const close = (ok) => {
      overlay.remove();
      resolve(ok);
    };
    const save = button("btn primary", "儲存", async () => {
      const key = input.value.trim();
      if (!key) return;
      status.textContent = "確認中…";
      let models;
      try {
        models = await chooseGeminiModels(key);
      } catch (e) {
        status.textContent = e.kind === "key" ? "這組金鑰無法使用，請確認是否複製完整。" : e.message;
        return;
      }
      if (!setGeminiKey(key, models)) {
        status.textContent = "這個瀏覽器無法儲存金鑰（可能是無痕模式）。";
        return;
      }
      close(true);
    });
    const studio = link("Google AI Studio", "https://aistudio.google.com/apikey");
    studio.target = "_blank";
    studio.rel = "noopener";
    const steps = el("ol", "modal-steps");
    const s1 = el("li");
    s1.append("用 Google 帳號登入 ", studio);
    steps.append(s1, el("li", null, "按「Create API key」建立金鑰（免費方案不用綁信用卡）"),
      el("li", null, "複製金鑰，貼在下面"));
    box.append(
      el("h2", "modal-title", "設定 Gemini 金鑰"),
      el("p", null, "對話練習由 Gemini 回答與評分。金鑰只存在這台裝置，不會上傳到 GitHub。"),
      steps,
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

// ---------- Prompts ----------

const LEARNER = "The learner is a Taiwanese adult practising everyday spoken English, around TOEIC 600-800.";

function transcript(p, msgs) {
  const lines = msgs.filter((m) => m.t === "ai" || m.t === "me")
    .map((m) => (m.t === "ai" ? "You (" + p.role + "): " : "Learner: ") + m.text);
  return "Situation (Traditional Chinese): " + p.scenario_zh + "\n" +
    "Your role: " + p.role + "\n\nConversation so far:\n" + lines.join("\n");
}

function askHelp(p, msgs, question) {
  const system = "You are an English tutor sitting next to a learner during a role-play speaking practice. " + LEARNER +
    " The learner is stuck and asks how to say something. Answer only what they asked: give 1-3 natural English ways" +
    " to say it that fit the situation and their level, simplest first. Do not write their whole answer to the" +
    " conversation unless that is exactly what they asked you to translate." +
    ' Reply as JSON: {"options":[{"en":"English wording","zh":"short note in Traditional Chinese (Taiwan): meaning or' +
    ' when to use it"}],"tip_zh":"optional one-sentence tip in Traditional Chinese (Taiwan), or an empty string"}';
  return gemini(system, transcript(p, msgs) + "\n\nThe learner asks: " + question, true);
}

function askReply(p, msgs) {
  const system = "You are role-playing in an everyday English conversation practice. " + LEARNER +
    " Stay in your role. Reply with ONE short, natural turn (1-2 sentences, at most 35 words) that reacts to what" +
    " the learner just said and ends with one question that keeps the conversation going. Use clear, common" +
    " English. Never correct the learner and never use Chinese. Write only your words: no quotes, no speaker label.";
  return gemini(system, transcript(p, msgs), false);
}

// What to grade and the JSON shape of a grade. `scope` is "last" (only the
// learner's latest answer; earlier turns are context) or "all" (the whole
// conversation, as a closing summary).
function gradeRules(scope) {
  const last = scope === "last";
  return "You are a supportive but honest English speaking coach. " + LEARNER +
    (last
      ? " Grade ONLY the learner's last turn (the final \"Learner:\" line); earlier turns are context and were graded already."
      : " Grade all of the learner's turns together, as a closing summary of the whole conversation.") +
    " Help the learner asked for is fine to use and does not lower the score. Score each from 1 to 5:\n" +
    "- relevance: does it respond to what was just asked and fit the situation? 1 = off topic, 5 = fully on point.\n" +
    "- completeness: does it really answer, with enough detail? A one- or two-word reply is at most 2; a full" +
    " answer with a reason or a detail is 4-5.\n" +
    "- grammar: 5 = no errors, 3 = errors that do not block meaning, 1 = hard to understand.\n" +
    "- naturalness: would a fluent speaker say it this way in this situation?\n" +
    "Write every explanation in Traditional Chinese (Taiwan); write English sentences in English.\n" +
    'A grade is a JSON object: {"scores":{"relevance":n,"completeness":n,"grammar":n,"naturalness":n},' +
    '"summary_zh":"' + (last ? "1-2 sentences" : "2-3 sentences") + ': what was good, and the single most important thing to improve",' +
    '"fixes":[{"you":"a learner sentence with a mistake or an unnatural part, copied exactly","better":"the same' +
    ' sentence corrected with as few changes as possible","why_zh":"short reason"}],' +
    '"native":"' + (last
      ? "how a fluent speaker might give this same answer, keeping the learner's own ideas, 1-2 sentences"
      : "how a fluent speaker might answer your opening line, keeping the learner's own ideas, 1-3 sentences") + '",' +
    '"expressions":[{"en":"a useful phrase for this situation","zh":"meaning in Traditional Chinese"}]}' +
    " List only sentences that need fixing in fixes (an empty list if none). Give " + (last ? "1-2" : "2-3") + " expressions.";
}

function askGrade(p, msgs, scope) {
  return gemini(gradeRules(scope) + "\nReply with the grade only.", transcript(p, msgs), true);
}

// Grades the learner's latest answer and, in the same request, writes the
// role's next line (one request per turn keeps within the free quota).
async function askTurn(p, msgs) {
  const system = gradeRules("last") + "\n\nYou also play " + p.role + " in this role-play. After grading, write the" +
    " role's next turn: ONE short, natural turn (1-2 sentences, at most 35 words) that reacts to what the learner" +
    " just said and ends with one question that keeps the conversation going. Clear, common English, no Chinese, no" +
    " corrections, no quotes or speaker label.\n" +
    'Reply as JSON: {"grade": <the grade object>, "reply": "the role\'s next turn"}';
  const res = await gemini(system, transcript(p, msgs), true);
  if (!res || typeof res.reply !== "string" || !res.reply.trim() || !res.grade) {
    throw new GeminiError("Gemini 的回答格式不對，請再試一次", "answer");
  }
  return { grade: res.grade, reply: res.reply.trim() };
}

// ---------- State (sessionStorage, per issue) ----------

function practiceLoad(date) {
  try {
    const s = JSON.parse(sessionStorage.getItem(PRACTICE_STATE) || "null");
    if (s && s.date === date) return s;
  } catch (e) {}
  return { date, open: null, items: {} };
}

function practiceSave(state) {
  try {
    sessionStorage.setItem(PRACTICE_STATE, JSON.stringify(state));
  } catch (e) {}
}

function freshItem(p) {
  return { phase: "answer", msgs: [{ t: "ai", text: p.opener }], helps: 0, followups: 0 };
}

// ---------- UI ----------

const SCORE_LABELS = [
  ["relevance", "切題"],
  ["completeness", "完整"],
  ["grammar", "文法"],
  ["naturalness", "自然"],
];

function lineWithSay(cls, text) {
  const row = el("div", cls);
  row.append(el("span", "pr-text", text), sayButton(text));
  return row;
}

function helpBubble(m) {
  const box = el("div", "pr-help");
  for (const o of m.options || []) {
    const row = lineWithSay("pr-help-line", o.en);
    if (o.zh) row.append(el("span", "pr-help-zh", o.zh));
    box.append(row);
  }
  if (m.tip) box.append(el("p", "pr-tip", "💡 " + m.tip));
  return box;
}

function clampScore(n) {
  const v = Math.round(Number(n));
  return v >= 1 && v <= 5 ? v : 1;
}

function gradeCard(m) {
  const r = m.result || {};
  const card = el("div", "pr-grade");
  const scores = SCORE_LABELS.map(([k]) => clampScore(r.scores?.[k]));
  const total = scores.reduce((a, b) => a + b, 0);
  card.append(el("div", "pr-grade-head", (m.all ? "🏁 整段對話總評" : "這句評分") + " · " + total + " / 20"));

  const bars = el("div", "pr-scores");
  SCORE_LABELS.forEach(([, label], i) => {
    const row = el("div", "pr-score");
    const bar = el("span", "pr-bar");
    const fill = el("span", "pr-fill s" + scores[i]);
    fill.style.width = scores[i] * 20 + "%";
    bar.append(fill);
    row.append(el("span", "pr-score-l", label), bar, el("span", "pr-score-n", String(scores[i])));
    bars.append(row);
  });
  card.append(bars);
  if (r.summary_zh) card.append(el("p", "pr-summary", r.summary_zh));

  const fixes = Array.isArray(r.fixes) ? r.fixes.filter((f) => f && f.better) : [];
  if (fixes.length) {
    card.append(el("h4", "pr-sub", "✏️ 修正"));
    for (const f of fixes) {
      const box = el("div", "pr-fix");
      if (f.you) box.append(el("div", "pr-you", f.you));
      box.append(lineWithSay("pr-better", f.better));
      if (f.why_zh) box.append(el("div", "pr-why", f.why_zh));
      card.append(box);
    }
  }
  if (r.native) {
    card.append(el("h4", "pr-sub", "🗣 母語人士可能這樣說"), lineWithSay("pr-native", r.native));
  }
  const exprs = Array.isArray(r.expressions) ? r.expressions.filter((x) => x && x.en) : [];
  if (exprs.length) {
    card.append(el("h4", "pr-sub", "📌 值得學的說法"));
    for (const x of exprs) {
      const row = lineWithSay("pr-expr", x.en);
      if (x.zh) row.append(el("span", "pr-help-zh", x.zh));
      card.append(row);
    }
  }
  if (m.helps) card.append(el("p", "pr-helps", "這次用了 " + m.helps + " 次「怎麼說」提示（不扣分）"));
  return card;
}

// One practice prompt, opened: the situation, the conversation, the input.
// `ctx` gives the stored item, saves it and runs Gemini requests (see
// practiceSection), so the panel can be redrawn while a request is running.
function practicePanel(p, ctx) {
  const panel = el("div", "pr-panel");
  const item = ctx.item();
  const busy = ctx.busy();

  panel.append(el("p", "pr-scene", p.scenario_zh));
  if (Array.isArray(p.hints) && p.hints.length) {
    const hints = el("details", "pr-hints");
    hints.append(el("summary", null, "看建議句型"));
    for (const h of p.hints) hints.append(lineWithSay("pr-hint", h));
    panel.append(hints);
  }

  const log = el("div", "pr-log");
  for (const m of item.msgs) {
    if (m.t === "ai") {
      const b = lineWithSay("pr-msg pr-ai", m.text);
      b.prepend(el("span", "pr-who", p.role));
      log.append(b);
    } else if (m.t === "me") log.append(el("div", "pr-msg pr-me", m.text));
    else if (m.t === "ask") log.append(el("div", "pr-msg pr-ask", "💡 " + m.text));
    else if (m.t === "help") log.append(helpBubble(m));
    else if (m.t === "grade") log.append(gradeCard(m));
  }
  panel.append(log);

  // A failed request after an answer was sent puts the answer back in the
  // box, so it can simply be sent again.
  const unsend = () => {
    const it = ctx.item();
    const last = it.msgs[it.msgs.length - 1];
    if (last && last.t === "me") {
      it.msgs.pop();
      it.draft = last.text;
      ctx.save(it);
    }
  };
  const pushGrade = (it, result, all) => {
    // The closing summary counts every hint of the conversation, a turn's
    // grade only those asked since the previous grade.
    const helps = all ? it.msgs.filter((m) => m.t === "ask").length : it.helps;
    it.msgs.push({ t: "grade", result, all, helps });
    it.helps = 0;
  };
  // First answer: grade it, then the reader chooses to retry or go on.
  const gradeFirst = () => ctx.run("評分中…", async () => {
    const result = await askGrade(p, ctx.item().msgs, "last");
    const it = ctx.item();
    pushGrade(it, result, false);
    it.phase = "graded";
    ctx.save(it);
  }, unsend);
  // Later answers: grade it and get the next question in one request.
  const answerAndContinue = () => ctx.run("評分中，對方也在想怎麼回…", async () => {
    const { grade, reply } = await askTurn(p, ctx.item().msgs);
    const it = ctx.item();
    pushGrade(it, grade, false);
    it.msgs.push({ t: "ai", text: reply });
    it.followups++;
    ctx.save(it);
  }, unsend);
  // End: grade the answer just sent (if any), then the whole conversation.
  // If only the summary fails, phase "finish" offers to ask for it again.
  const finish = (gradeLast) => ctx.run("評分中…", async () => {
    if (gradeLast) {
      const result = await askGrade(p, ctx.item().msgs, "last");
      const it = ctx.item();
      pushGrade(it, result, false);
      it.phase = "finish";
      ctx.save(it);
    } else {
      const it = ctx.item();
      it.phase = "finish";
      ctx.save(it);
    }
    const overall = await askGrade(p, ctx.item().msgs, "all");
    const it = ctx.item();
    pushGrade(it, overall, true);
    it.phase = "done";
    ctx.save(it);
  }, gradeLast && unsend);
  const nextQuestion = () => ctx.run("對方正在回覆…", async () => {
    const text = await askReply(p, ctx.item().msgs);
    const it = ctx.item();
    it.msgs.push({ t: "ai", text });
    it.followups++;
    it.phase = "chat";
    ctx.save(it);
  });
  const withKey = async (fn) => {
    if (getGeminiKey() || (await askGeminiKey())) fn();
  };
  const restart = () => {
    ctx.save(freshItem(p));
    ctx.redraw();
  };

  const actions = el("div", "pr-actions");
  if (item.phase === "answer" || item.phase === "chat") {
    const box = el("textarea", "pr-input");
    box.rows = 3;
    box.placeholder = "用英文回答…（不會說的部分，打中文後按「💡 怎麼說」）";
    box.value = item.draft || "";
    box.addEventListener("input", () => {
      const it = ctx.item();
      it.draft = box.value;
      ctx.save(it);
    });

    const send = button("btn primary", item.phase === "answer" ? "送出回答" : "送出", () => {
      const text = box.value.trim();
      if (!text) return;
      if (CJK_RE.test(text)) return toast("回答要全用英文喔，不會的部分可以按「💡 怎麼說」");
      withKey(() => {
        const it = ctx.item();
        it.msgs.push({ t: "me", text });
        it.draft = "";
        ctx.save(it);
        if (it.phase === "answer") gradeFirst();
        else if (it.followups >= PRACTICE_FOLLOWUPS) finish(true);
        else answerAndContinue();
      });
    });
    const help = button("btn", "💡 怎麼說", () => {
      const q = box.value.trim();
      if (!q) return toast("先在框裡打出想問的，例如：「加班到很晚」怎麼說");
      withKey(() => ctx.run("查詢中…", async () => {
        const res = await askHelp(p, ctx.item().msgs, q);
        const it = ctx.item();
        it.msgs.push({ t: "ask", text: q }, {
          t: "help",
          options: Array.isArray(res.options) ? res.options.filter((o) => o && o.en).slice(0, 3) : [],
          tip: res.tip_zh || "",
        });
        it.helps++;
        it.draft = "";
        ctx.save(it);
      }));
    });
    actions.append(help);
    if (item.phase === "chat") {
      // An answer still in the box is sent and graded first, not dropped.
      actions.append(button("btn", "結束並評分", () => {
        const text = box.value.trim();
        if (text && CJK_RE.test(text)) return toast("回答要全用英文喔，不會的部分可以按「💡 怎麼說」");
        withKey(() => {
          if (!text) return finish(false);
          const it = ctx.item();
          it.msgs.push({ t: "me", text });
          it.draft = "";
          ctx.save(it);
          finish(true);
        });
      }));
    }
    actions.append(send);
    panel.append(box, actions);
  } else if (item.phase === "graded") {
    actions.append(button("btn", "重新作答", restart),
      button("btn primary", "繼續聊下去", () => withKey(nextQuestion)));
    panel.append(actions);
  } else if (item.phase === "finish") {
    actions.append(button("btn", "再練一次", restart),
      button("btn primary", "看整段總評", () => withKey(() => finish(false))));
    panel.append(actions);
  } else {
    actions.append(button("btn", "再練一次", restart));
    panel.append(actions);
  }

  const status = el("p", "pr-status" + (ctx.error() ? " err" : ""), busy || ctx.error() || "");
  if (busy) panel.querySelectorAll("button, textarea").forEach((x) => (x.disabled = true));
  panel.append(status);
  return panel;
}

// The "💬 對話練習" section of the home page.
function practiceSection(date, dayData) {
  const section = el("section", "practice");
  section.append(el("h2", "home-h", "💬 對話練習"));
  const prompts = Array.isArray(dayData?.practice) ? dayData.practice : [];
  if (!prompts.length) {
    section.append(el("p", "pr-none", "這期還沒有對話題目，早上的文章加入題目後就會出現。"));
    return section;
  }
  section.append(el("p", "pr-intro", "用英文回答對方的話。不會說的地方可以先問「怎麼說」，答完會幫你評分。"));

  const state = practiceLoad(date);
  const busy = {}; // prompt index -> status text while a request runs
  const errors = {}; // prompt index -> last error message
  const list = el("div", "pr-list");
  section.append(list);

  function draw(focusKey) {
    list.replaceChildren();
    prompts.forEach((p, i) => {
      const key = String(i);
      const item = state.items[key];
      const open = state.open === key;
      const graded = item && item.msgs.some((m) => m.t === "grade");
      const head = button("pr-card" + (open ? " open" : ""), "", () => {
        state.open = open ? null : key;
        if (!state.items[key]) state.items[key] = freshItem(p);
        practiceSave(state);
        draw();
      });
      head.setAttribute("aria-expanded", open ? "true" : "false");
      head.append(
        el("span", "pr-kind", p.kind === "article" ? "📰 文章延伸" : "☕ 日常"),
        el("span", "pr-title", p.title_zh),
        el("span", "pr-state", busy[key] ? "⏳" : graded ? "✅ 已評分" : item && item.msgs.length > 1 ? "練習中" : "")
      );
      list.append(head);
      if (!open) return;
      if (p.kind === "article" && p.article) list.append(link("先讀文章 " + p.article + " →", articleUrl(date, p.article), "pr-article"));

      const ctx = {
        item: () => state.items[key] || (state.items[key] = freshItem(p)),
        save: (it) => {
          state.items[key] = it;
          practiceSave(state);
        },
        busy: () => busy[key] || "",
        error: () => errors[key] || "",
        redraw: () => draw(key),
        run: async (label, fn, onFail) => {
          busy[key] = label;
          delete errors[key];
          draw(key);
          try {
            await fn();
          } catch (e) {
            errors[key] = (e.message || "發生錯誤，請再試一次") + (e.detail ? "\n" + e.detail : "");
            if (onFail) onFail();
            if (e.kind === "key") setGeminiKey("");
          }
          delete busy[key];
          draw(key);
        },
      };
      const panel = practicePanel(p, ctx);
      list.append(panel);
      if (focusKey === key) panel.querySelector(".pr-status").scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }
  draw();
  return section;
}

// ---------- Settings ----------

function practiceSettingsGroup() {
  const test = button("btn", "測試連線", async () => {
    test.disabled = true;
    testNote.textContent = "測試中…（可能要試幾個模型，最多約 1 分鐘）";
    testNote.classList.remove("err");
    try {
      await gemini("You are a connection test. Reply with exactly: OK", "Test", false);
      testNote.textContent = "✅ 連線正常，使用模型：" + getGeminiModel();
    } catch (e) {
      testNote.textContent = "❌ " + e.message + (e.detail ? "\n" + e.detail : "");
      testNote.classList.add("err");
      if (e.kind === "key") setGeminiKey("");
    }
    test.disabled = false;
    drawRow();
  });
  const testNote = el("span", "set-note set-test", "送出一個很短的請求，確認 Gemini 能正常回答");
  const testRow = settingRow("連線測試", null, test);
  testRow.querySelector(".set-text").append(testNote);
  const group = settingGroup("💬 對話練習（Gemini）", settingRow("Gemini 金鑰", null, null), testRow);
  const row = group.querySelector(".set-row");
  function drawRow() {
    const has = !!getGeminiKey();
    testRow.hidden = !has;
    row.querySelector(".set-note")?.remove();
    row.querySelector(".btn")?.remove();
    const model = getGeminiModel();
    row.querySelector(".set-text").append(el("span", "set-note",
      has ? "✅ 已設定" + (model ? "（模型：" + model + "）" : "") : "尚未設定：首頁的對話練習需要 Gemini 金鑰（免費）"));
    row.append(has
      ? button("btn", "移除金鑰", () => {
          if (confirm("要移除這台裝置上的 Gemini 金鑰嗎？")) {
            setGeminiKey("");
            drawRow();
          }
        })
      : button("btn primary", "設定金鑰", async () => {
          if (await askGeminiKey()) drawRow();
        }));
  }
  drawRow();
  return group;
}

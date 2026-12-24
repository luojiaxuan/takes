import { ANALYSIS_RATE, Mic, resample, speechChunks, takeStats, wavBlob } from "./lib/audio.js";
import { runChecks } from "./lib/checks.js";
import { STRINGS } from "./lib/i18n.js";
import { store } from "./lib/store.js";

const VERSION = "2026-12-24.1";
const RETRY_S = [5, 15, 60];
const PROCESSING = ["echoCancellation", "noiseSuppression", "autoGainControl", "voiceIsolation"];
// After this many failed takes where only the wording check failed, the recorder may vouch for
// the take; the recognizer sometimes mishears a line said correctly, and these takes are reviewed.
const VOUCH_AFTER = 2;
const WORDING = new Set(["line_fail", "after_fail", "closing_fail"]);

const S = {
  pkg: null,
  L: STRINGS.zh,
  profile: null,
  rid: "",
  claimed: {},
  groups: {},
  taken: {},
  overall: null,
  done: new Set(),
  redo: new Set(),
  skipped: new Set(),
  stats: new Map(),
  attempts: new Map(),
  wordingFails: new Map(),
  mic: null,
  micWarn: "",
  worker: null,
  model: { state: "loading", pct: 0 },
  modelReady: null,
  calls: new Map(),
  nextId: 0,
  view: "home",
  cat: null,
  seq: [],
  cur: 0,
  take: null,
  busy: "",
  queued: 0,
  retryIn: 0,
  failures: 0,
  pumping: false,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const storeKey = (k) => `${S.pkg.id}:${S.rid}:${k}`;
const redoList = () => (location.hash.split(".")[2] || "").split(",").filter(Boolean);
const redoneKey = () => `takes:redone:${S.rid}:${redoList().join(",")}`;
const redone = () => JSON.parse(localStorage.getItem(redoneKey()) || "[]");
const t = (k, p = {}) => (typeof S.L[k] === "function" ? S.L[k](p) : S.L[k]);

function el(tag, props, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = v;
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

function b64urlBytes(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function loadPackage() {
  const [id, key] = location.hash.slice(1).split(".");
  if (!id || !key) throw new Error("link");
  const res = await fetch(`p/${id}.bin`, { cache: "no-cache" });
  if (!res.ok) throw new Error("link");
  const buf = new Uint8Array(await res.arrayBuffer());
  const k = await crypto.subtle.importKey("raw", b64urlBytes(key), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, k, buf.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

// The recorder's id is derived from their name, so the same name continues on another device.
async function recorderId(name) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name.trim()));
  return [...new Uint8Array(digest)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function post(body) {
  const res = await fetch(S.pkg.endpoint, {
    method: "POST",
    body: JSON.stringify({ recorder: S.rid, set: S.pkg.set, ...body }),
  });
  const out = await res.json();
  if (!out.ok) throw new Error(out.error || "server");
  return out;
}

function bytesBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Takes queued by pages before 2026-12-21 hold a Blob.
function blobBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// ---- speech models in the worker ----

function startWorker() {
  S.worker = new Worker("worker.js", { type: "module" });
  S.modelReady = new Promise((resolve, reject) => {
    S.worker.onmessage = ({ data }) => {
      if (data.t === "progress") {
        S.model.pct = Math.floor((100 * data.loaded) / data.total);
        renderModel();
      } else if (data.t === "ready") {
        S.model.state = "ready";
        renderModel();
        resolve();
      } else if (data.t === "result") {
        S.calls.get(data.id).resolve(data.value);
        S.calls.delete(data.id);
      } else if (data.t === "error") {
        if (S.calls.has(data.id)) {
          S.calls.get(data.id).reject(new Error(data.message));
          S.calls.delete(data.id);
        } else {
          S.model.state = "failed";
          renderModel();
          reject(new Error(data.message));
        }
      }
    };
  });
  const asr = S.pkg.asr;
  S.worker.postMessage({ t: "load", model: asr.model, lang: asr.language, simplified: asr.simplified });
}

function call(type, payload) {
  return new Promise((resolve, reject) => {
    const id = ++S.nextId;
    S.calls.set(id, { resolve, reject });
    S.worker.postMessage({ t: type, id, ...payload });
  });
}

// ---- server state, drawing cards, uploads ----

async function refresh() {
  const out = await post({ a: "list" });
  for (const f of out.own) if (!S.redo.has(f)) S.done.add(f);
  S.groups = Object.fromEntries(S.pkg.categories.map((c) => [c.key, out.groups[c.key] || []]));
  S.claimed = Object.fromEntries(S.pkg.categories.map((c) => [c.key, S.groups[c.key].flat()]));
  S.taken = out.taken;
  S.overall = out.overall;
}

// Back to the home page, with everyone's progress fetched again in the background.
function goHome() {
  S.view = "home";
  S.take = null;
  render();
  refresh()
    .then(() => S.view === "home" && render())
    .catch((err) => console.warn("progress not refreshed", err));
}

async function draw(cat, n) {
  const out = await post({ a: "claim", category: cat, units: S.pkg.units[cat], n, profile: S.profile });
  if (out.claimed.length) S.groups[cat].push(out.claimed);
  S.claimed[cat] = S.groups[cat].flat();
  S.taken[cat] = out.taken;
  return out.claimed.length;
}

async function pump() {
  if (S.pumping) return;
  S.pumping = true;
  try {
    for (;;) {
      const items = (await store.all("queue")).filter((i) => i.key.startsWith(`${S.pkg.id}:${S.rid}:`));
      S.queued = items.length;
      renderStatus();
      if (!items.length) break;
      const it = items[0];
      try {
        const audio = it.audio ? bytesBase64(it.audio) : await blobBase64(it.blob);
        await post({ a: "put", file: it.file, card_done: it.card_done, audio, meta: it.meta });
        await store.del("queue", it.key);
        S.failures = 0;
      } catch (err) {
        S.retryIn = RETRY_S[Math.min(S.failures++, RETRY_S.length - 1)];
        renderStatus();
        await sleep(S.retryIn * 1000);
        S.retryIn = 0;
      }
    }
  } finally {
    S.pumping = false;
    renderStatus();
  }
}

// ---- navigation ----

function segmentsOf(cat) {
  return S.claimed[cat].flatMap((id) => S.pkg.cards[id].map((seg) => ({ ...seg, cat })));
}

const isDone = (seg) => S.done.has(seg.file);
const cardDone = (id) => S.pkg.cards[id].every((s) => S.done.has(s.file));
const doneGroups = (cat) => S.groups[cat].filter((g) => g.every(cardDone)).length;
const introParams = () => {
  const p = S.pkg;
  return { q: p.quota, n: p.draw, total: p.quota * p.categories.length, m: p.quota * p.categories.reduce((m, c) => m + c.minutes, 0) };
};

async function openCategory(cat, introSeen = false) {
  S.cat = cat;
  S.seq = segmentsOf(cat);
  if (!S.seq.some((s) => !isDone(s))) {
    S.busy = cat;
    render();
    let n;
    try {
      n = await draw(cat, S.pkg.draw);
    } catch (err) {
      S.busy = "";
      S.view = "home";
      render();
      return alert(t("error", { msg: err.message }));
    }
    S.busy = "";
    if (!n) return showEnd(true);
    S.seq = segmentsOf(cat);
    S.skipped.clear();
  }
  if (!introSeen && S.seq.some((s) => s.mode === "other" && !isDone(s))) {
    S.view = "intro";
    return render();
  }
  const first = S.seq.find((s) => !isDone(s) && !S.skipped.has(s.file));
  if (first) goto(S.seq.indexOf(first));
  else showEnd(false);
}

function goto(i) {
  S.cur = i;
  S.take = null;
  S.view = "seg";
  render();
  window.scrollTo(0, 0);
}

function goNext() {
  const next = S.seq.find((s, i) => i > S.cur && !isDone(s) && !S.skipped.has(s.file));
  if (next) goto(S.seq.indexOf(next));
  else showEnd(false);
}

function skip(seg) {
  S.skipped.add(seg.file);
  goNext();
}

function showEnd(exhausted) {
  S.view = exhausted ? "exhausted" : "end";
  S.take = null;
  render();
}

// ---- recording ----

async function ensureMic() {
  if (S.mic) return S.mic;
  S.mic = await Mic.open();
  const settings = S.mic.device().settings;
  S.micWarn = PROCESSING.filter((k) => settings[k] === true).join(", ");
  return S.mic;
}

async function record(seg) {
  let mic;
  try {
    mic = await ensureMic();
  } catch (err) {
    S.take = { state: "error", msg: t("mic_denied") };
    return render();
  }
  let autoStopped = 0;
  await mic.start();
  const t0 = performance.now();
  S.take = { state: "recording" };
  render();
  mic.onMeter = (v) => {
    const bar = document.getElementById("meter");
    if (bar) bar.style.width = `${Math.min(100, Math.max(0, (20 * Math.log10(v + 1e-6) + 60) * (100 / 60)))}%`;
  };
  const timer = setInterval(() => {
    const label = document.getElementById("timer");
    if (label) label.textContent = t("recording", { s: Math.floor((performance.now() - t0) / 1000) });
  }, 250);
  await new Promise((resolve) => {
    S.take.stop = resolve;
    setTimeout(() => {
      autoStopped = seg.max_s;
      resolve();
    }, seg.max_s * 1000);
  });
  clearInterval(timer);
  mic.onMeter = null;
  const raw = await mic.stop();
  await analyse(seg, raw, mic.rate, autoStopped);
}

async function analyse(seg, raw, rate, autoStopped) {
  S.attempts.set(seg.file, (S.attempts.get(seg.file) || 0) + 1);
  S.take = { state: S.model.state === "ready" ? "analysing" : "waiting_model" };
  render();
  try {
    await S.modelReady;
    S.take.state = "analysing";
    render();
    const x16 = resample(raw, rate, ANALYSIS_RATE);
    const probs = await call("vad", { x: x16 });
    const stats = takeStats(x16, raw, speechChunks(probs, x16.length));
    const { results, texts } = await runChecks(
      seg,
      { stats, x16 },
      { transcribe: (parts) => call("asr", { parts }), statsOf: (f) => S.stats.get(f) },
    );
    const failed = results.filter((r) => r.ok === false);
    if (failed.length && failed.every((r) => WORDING.has(r.k))) S.wordingFails.set(seg.file, (S.wordingFails.get(seg.file) || 0) + 1);
    const blob = wavBlob(raw, rate);
    S.take = { state: "result", blob, url: URL.createObjectURL(blob), rate, stats, texts, results, autoStopped, pass: !failed.length };
  } catch (err) {
    S.take = { state: "error", msg: t("error", { msg: err.message }) };
  }
  render();
}

async function accept(seg, vouched = false) {
  const tk = S.take;
  const p = S.pkg;
  const meta = {
    version: VERSION,
    package: p.id,
    set: p.set,
    recorder: S.rid,
    name: S.profile.name,
    gender: S.profile.gender,
    file: seg.file,
    card: seg.card,
    segment: seg.segment,
    mode: seg.mode,
    say: seg.say,
    rate: tk.rate,
    asr: p.asr,
    stats: tk.stats,
    texts: tk.texts,
    results: tk.results,
    confirmed: seg.confirm ? true : undefined,
    vouched: vouched || undefined,
    attempts: S.attempts.get(seg.file),
    device: S.mic.device(),
    recorded_at: new Date().toISOString(),
  };
  // The take is queued as bytes: WebKit refuses to store a Blob in IndexedDB in a private window.
  try {
    await store.put("queue", { key: storeKey(seg.file), file: seg.file, card_done: cardDone(seg.card), audio: await tk.blob.arrayBuffer(), meta });
  } catch (err) {
    console.warn("take not saved", err);
    S.take = { state: "error", msg: t("not_saved") };
    return render();
  }
  S.done.add(seg.file);
  if (S.redo.delete(seg.file)) localStorage.setItem(redoneKey(), JSON.stringify([...redone(), seg.file]));
  await store.put("stats", { key: storeKey(seg.file), stats: tk.stats });
  S.stats.set(seg.file, tk.stats);
  URL.revokeObjectURL(tk.url);
  pump();
  goNext();
}

// ---- rendering ----

const mount = (...kids) =>
  document.getElementById("main").replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));

function renderModel() {
  const node = document.getElementById("model");
  if (!node) return;
  node.textContent =
    S.model.state === "ready" ? t("model_ready") : S.model.state === "failed" ? t("model_failed") : t("model_loading", { pct: S.model.pct });
  node.className = `status ${S.model.state}`;
}

function renderStatus() {
  const node = document.getElementById("upload");
  if (!node) return;
  const n = Math.max(0, S.done.size - S.queued);
  node.textContent = S.retryIn ? t("upload_retry", { s: S.retryIn }) : S.queued ? t("uploading", { n, q: S.queued }) : t("uploaded", { n });
  node.className = `pill ${S.retryIn ? "warn" : S.queued ? "busy" : ""}`;
}

function header() {
  const busy = S.take && !["result", "error"].includes(S.take.state);
  if (S.view === "profile") return el("header", {}, el("span"));
  return el(
    "header",
    {},
    busy ? el("span") : el("button", { class: "link", onclick: goHome }, t("home")),
    el("span", { id: "upload", class: "pill" }),
  );
}

function renderProfile() {
  let gender = "";
  const name = el("input", { id: "name", type: "text", autocomplete: "name", placeholder: t("name_placeholder") });
  const go = el("button", { class: "primary", disabled: true }, t("start"));
  const update = () => (go.disabled = !(name.value.trim() && gender));
  name.addEventListener("input", update);
  const choices = el(
    "div",
    { class: "choices" },
    S.L.genders.map(([value, label]) =>
      el(
        "button",
        {
          class: "secondary",
          onclick: (e) => {
            gender = value;
            for (const b of choices.children) b.classList.toggle("chosen", b === e.currentTarget);
            update();
          },
        },
        label,
      ),
    ),
  );
  go.addEventListener("click", async () => {
    S.profile = { name: name.value.trim(), gender };
    try {
      localStorage.setItem(`takes:profile:${S.pkg.set}`, JSON.stringify(S.profile));
    } catch (err) {
      console.warn("profile not kept on this device", err);
    }
    await enter();
  });
  mount(
    header(),
    el("h1", {}, t("welcome")),
    el("p", {}, t("intro", introParams())),
    el("label", { class: "label", for: "name" }, t("name_label")),
    name,
    el("p", { class: "label" }, t("gender_label")),
    choices,
    el("div", { class: "controls" }, go),
  );
}

function renderHome() {
  const p = S.pkg;
  const ip = introParams();
  const required = p.categories.reduce((n, c) => n + Math.min(p.quota, doneGroups(c.key)), 0);
  const all = p.categories.reduce((n, c) => n + doneGroups(c.key), 0);
  const ov = S.overall || { people: 0, groups: 0 };
  mount(
    header(),
    el("h1", {}, t("hello", { name: S.profile.name })),
    el(
      "section",
      { class: "session overall" },
      el("h2", {}, t("overall_title")),
      el("p", {}, t("overall", { people: ov.people, groups: ov.groups, total: p.target_groups })),
      el("div", { class: "bar" }, el("div", { style: `width:${Math.min(100, (100 * ov.groups) / p.target_groups)}%` })),
    ),
    el("p", { class: required >= ip.total ? "verdict ok" : "do" }, required >= ip.total ? t("quota_done", { n: p.draw }) : t("quota_summary", { total: ip.total, done: required, all })),
    el("p", {}, t("intro", ip)),
    el("ul", { class: "tips" }, S.L.tips.map((x) => el("li", {}, x))),
    el("p", { id: "model", class: "status" }),
    p.categories.map((c) => {
      const left = segmentsOf(c.key).filter((s) => !isDone(s)).length;
      const remaining = Math.max(0, p.units[c.key].flat().length - (S.taken[c.key] || 0));
      const current = S.groups[c.key].find((g) => !g.every(cardDone));
      const started = current && current.some((id) => S.pkg.cards[id].some(isDone));
      const label = S.busy === c.key ? t("drawing") : left ? (started ? t("resume") : t("start")) : t("draw_extra", { n: p.draw });
      return el(
        "section",
        { class: "session" },
        el("h2", {}, c.title),
        el("p", { class: "muted" }, c.intro),
        el(
          "p",
          { class: "muted" },
          t("cat_progress", { done: doneGroups(c.key), q: p.quota, m: c.minutes }),
          current ? t("cat_current", { a: current.filter(cardDone).length, b: current.length }) : "",
        ),
        el("div", { class: "bar" }, el("div", { style: `width:${current ? (100 * current.filter(cardDone).length) / current.length : 100}%` })),
        el("button", { class: left ? "primary" : "secondary", disabled: S.busy === c.key || (!left && !remaining), onclick: () => openCategory(c.key) }, label),
      );
    }),
  );
  renderModel();
  renderStatus();
}

function renderIntro() {
  const lines = S.seq.filter((s) => s.mode === "other" && !isDone(s));
  const text = lines.map((s, i) => `${i + 1}. ${s.say}`).join("\n");
  const copied = el("span", { class: "muted" });
  mount(
    header(),
    el("h2", {}, t("others_title", { n: lines.length })),
    el("p", {}, t("others_body")),
    el("pre", { class: "lines" }, text),
    el(
      "div",
      { class: "controls" },
      el(
        "button",
        {
          class: "secondary",
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(text);
              copied.textContent = t("copied");
            } catch (err) {
              copied.textContent = t("copy_failed");
            }
          },
        },
        t("copy"),
      ),
      copied,
      el("button", { class: "primary", onclick: () => openCategory(S.cat, true) }, t("start")),
    ),
  );
  renderStatus();
}

function resultList(results) {
  return el(
    "ul",
    { class: "results" },
    results.map((r) =>
      el("li", { class: r.ok === true ? "ok" : r.ok === false ? "bad" : "info" }, el("span", { class: "mark" }, r.ok === true ? "✓" : r.ok === false ? "✗" : "·"), t(r.k, r.p)),
    ),
  );
}

function controls(seg) {
  const tk = S.take;
  if (!tk) {
    return [
      el("button", { class: "record", onclick: () => record(seg) }, t("record")),
      el("p", { class: "muted" }, t("record_hint")),
      seg.mode === "other" ? el("button", { class: "secondary", onclick: () => skip(seg) }, t("skip_other")) : null,
      S.micWarn ? el("p", { class: "note" }, t("mic_processed", { which: S.micWarn })) : null,
    ];
  }
  if (tk.state === "recording") {
    return [
      el("button", { class: "record on", onclick: () => tk.stop() }, t("stop")),
      el("p", { id: "timer", class: "muted" }, t("recording", { s: 0 })),
      el("div", { class: "meter" }, el("div", { id: "meter" })),
    ];
  }
  if (["analysing", "waiting_model"].includes(tk.state)) {
    return [
      el("p", { class: "busy-text" }, t(tk.state === "analysing" ? "analyzing" : "waiting_model")),
      tk.state === "waiting_model" ? el("p", { id: "model", class: "status" }) : null,
    ];
  }
  if (tk.state === "error") {
    return [el("p", { class: "note bad" }, tk.msg), el("button", { class: "primary", onclick: () => ((S.take = null), render()) }, t("retake"))];
  }
  const retake = (cls) => el("button", { class: cls, onclick: () => ((S.take = null), render()) }, t("retake"));
  const canVouch =
    !tk.pass && (S.wordingFails.get(seg.file) || 0) >= VOUCH_AFTER && tk.results.filter((r) => r.ok === false).every((r) => WORDING.has(r.k));
  const buttons = !tk.pass
    ? [retake("primary"), canVouch ? el("button", { class: "secondary", onclick: () => accept(seg, true) }, t("vouch")) : null]
    : seg.confirm
      ? [el("p", { class: "confirm" }, seg.confirm), el("button", { class: "primary", onclick: () => accept(seg) }, t("yes_next")), retake("secondary")]
      : [el("button", { class: "primary", onclick: () => accept(seg) }, t("next")), retake("secondary")];
  return [
    el("p", { class: `verdict ${tk.pass ? "ok" : "bad"}` }, tk.pass ? t("pass") : t("fail")),
    tk.autoStopped ? el("p", { class: "muted" }, t("auto_stopped", { s: tk.autoStopped })) : null,
    resultList(tk.results),
    el("audio", { controls: true, src: tk.url, preload: "auto" }),
    buttons,
  ];
}

// A prompt the recorder can paste into any chat assistant for the reasoning, a spoken example and
// recording tips on a think-out-loud card.
function aiPrompt(seg) {
  const task = [
    seg.scenario,
    seg.facts && seg.facts.length ? `${t("ai_facts")}\n${seg.facts.map((f) => `- ${f}`).join("\n")}` : null,
    seg.note,
    seg.closing ? t("ai_closing", { c: seg.closing }) : null,
  ];
  return S.pkg.ai_prompt.replace("{task}", task.filter(Boolean).join("\n\n"));
}

function aiHelp(seg) {
  const text = aiPrompt(seg);
  const out = el("div");
  return el(
    "div",
    { class: "ai" },
    el("p", { class: "muted" }, t("ai_hint")),
    el(
      "button",
      {
        class: "secondary",
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(text);
            out.replaceChildren(el("p", { class: "muted" }, t("copied")));
          } catch (err) {
            out.replaceChildren(el("p", { class: "muted" }, t("copy_failed")), el("pre", { class: "lines" }, text));
          }
        },
      },
      t("ai_copy"),
    ),
    out,
  );
}

function renderSeg() {
  const seg = S.seq[S.cur];
  const done = S.seq.filter(isDone).length;
  const cat = S.pkg.categories.find((c) => c.key === seg.cat);
  const prev = S.seq[S.cur - 1];
  mount(
    header(),
    el("p", { class: "muted" }, `${cat.title} · ${t("seg_progress", { done, total: S.seq.length })}`, isDone(seg) ? ` · ${t("finished")}` : ""),
    el(
      "section",
      { class: "card" },
      el("h2", {}, seg.title),
      seg.scenario ? el("p", { class: "scenario" }, seg.scenario) : null,
      seg.facts && seg.facts.length ? [el("p", { class: "label" }, t("facts")), el("ul", {}, seg.facts.map((f) => el("li", {}, f)))] : null,
      seg.note ? el("p", { class: "note" }, seg.note) : null,
    ),
    el("p", { class: "do" }, seg.do),
    seg.say ? el("div", { class: "say" }, el("p", { class: "label" }, t("say")), el("p", { class: "line" }, seg.say)) : null,
    seg.example ? el("div", { class: "example" }, el("p", { class: "label" }, t("example")), el("p", {}, seg.example)) : null,
    seg.ai && !S.take ? aiHelp(seg) : null,
    el("div", { class: "controls" }, controls(seg)),
    prev && (!S.take || ["result", "error"].includes(S.take.state))
      ? el("button", { class: "link", onclick: () => goto(S.cur - 1) }, `← ${t("back")}`)
      : null,
  );
  renderModel();
  renderStatus();
}

function renderEnd() {
  const pending = S.seq.filter((s) => !isDone(s));
  const home = el("button", { class: "secondary", onclick: goHome }, t("home"));
  if (S.view === "exhausted") return mount(header(), el("h2", {}, t("exhausted")), home);
  mount(
    header(),
    pending.length
      ? [
          el("h2", {}, t("pending_title", { n: pending.length })),
          el("p", {}, t("pending_body")),
          el("pre", { class: "lines" }, pending.map((s) => `${s.title}: ${s.say}`).join("\n")),
          el("button", { class: "primary", onclick: () => (S.skipped.clear(), openCategory(S.cat, true)) }, t("record_pending")),
          home,
        ]
      : [el("h2", {}, t("chunk_done")), home, el("button", { class: "secondary", onclick: () => openCategory(S.cat) }, t("draw_extra", { n: S.pkg.draw }))],
  );
  renderStatus();
}

function render() {
  if (S.view === "profile") renderProfile();
  else if (S.view === "home") renderHome();
  else if (S.view === "intro") renderIntro();
  else if (S.view === "seg") renderSeg();
  else renderEnd();
}

async function enter() {
  S.rid = await recorderId(S.profile.name);
  // A link can end in a list of files to record again: they open as not recorded until their new take is saved.
  S.redo = new Set(redoList().filter((f) => !redone().includes(f)));
  try {
    for (const row of await store.all("stats")) {
      if (row.key.startsWith(`${S.pkg.id}:${S.rid}:`)) S.stats.set(row.key.split(":").pop(), row.stats);
    }
    for (const row of await store.all("queue")) {
      if (row.key.startsWith(`${S.pkg.id}:${S.rid}:`)) S.done.add(row.key.split(":").pop());
    }
  } catch (err) {
    console.warn("local storage unavailable", err);
  }
  S.view = "home";
  mount(el("p", { class: "muted" }, t("opening")));
  try {
    await refresh();
    let drew = false;
    for (const c of S.pkg.categories) {
      for (let k = S.groups[c.key].length; k < S.pkg.quota; k++) {
        mount(el("p", { class: "muted" }, t("drawing_quota")));
        await draw(c.key, S.pkg.draw);
        drew = true;
      }
    }
    if (drew) await refresh();
  } catch (err) {
    return mount(el("p", { class: "note bad" }, t("error", { msg: err.message })));
  }
  render();
  pump();
}

async function boot() {
  mount(el("p", { class: "muted" }, t("opening")));
  try {
    S.pkg = await loadPackage();
  } catch (err) {
    mount(el("p", { class: "note bad" }, t("bad_link")));
    return;
  }
  S.L = STRINGS[S.pkg.ui];
  document.documentElement.lang = S.pkg.ui === "zh" ? "zh-CN" : "en";
  startWorker();
  S.modelReady.catch(() => {});
  try {
    S.profile = JSON.parse(localStorage.getItem(`takes:profile:${S.pkg.set}`) || "null");
  } catch (err) {
    S.profile = null;
  }
  if (S.profile) return enter();
  S.view = "profile";
  render();
}

window.addEventListener("beforeunload", (e) => {
  if (S.queued) {
    e.preventDefault();
    e.returnValue = t("leave_warn");
  }
});

window.addEventListener("hashchange", () => location.reload());

boot();

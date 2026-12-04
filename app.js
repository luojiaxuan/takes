import { ANALYSIS_RATE, Mic, resample, speechChunks, takeStats, wavBlob } from "./lib/audio.js";
import { runChecks } from "./lib/checks.js";
import { STRINGS } from "./lib/i18n.js";
import { store } from "./lib/store.js";

const VERSION = "2026-12-03.1";
const PRE_PLAY_S = 1.0;
const POST_PLAY_S = 1.5;
const RETRY_S = [5, 15, 60];
const PROCESSING = ["echoCancellation", "noiseSuppression", "autoGainControl", "voiceIsolation"];
// After this many failed takes where only the wording check failed, the recorder may vouch for
// the take; the recognizer sometimes mishears a line said correctly, and these takes are reviewed.
const VOUCH_AFTER = 2;
const WORDING = new Set(["line_fail", "after_fail", "closing_fail"]);

const S = {
  pkg: null,
  L: STRINGS.zh,
  seq: [],
  done: new Set(),
  avail: new Set(),
  stats: new Map(),
  attempts: new Map(),
  wordingFails: new Map(),
  clips: new Map(),
  mic: null,
  micWarn: "",
  worker: null,
  model: { state: "loading", pct: 0 },
  modelReady: null,
  calls: new Map(),
  nextId: 0,
  view: "home",
  session: 0,
  cur: 0,
  take: null,
  queued: 0,
  retryIn: 0,
  failures: 0,
  pumping: false,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (seg) => (seg.mode === "companion" ? `c:${seg.file}` : seg.file);
const storeKey = (k) => `${S.pkg.id}:${k}`;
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

async function post(body) {
  const p = S.pkg;
  const res = await fetch(p.endpoint, {
    method: "POST",
    body: JSON.stringify({ recorder: p.recorder, set: p.set, ...body }),
  });
  const out = await res.json();
  if (!out.ok) throw new Error(out.error || "server");
  return out;
}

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

// ---- server state and uploads ----

async function refresh() {
  const p = S.pkg;
  const out = await post({ a: "list", partner: p.partner && p.partner.id });
  for (const f of out.own) S.done.add(f);
  for (const f of out.mine || []) S.done.add(`c:${f}`);
  S.avail = new Set(out.forme);
}

async function pump() {
  if (S.pumping) return;
  S.pumping = true;
  try {
    for (;;) {
      const items = (await store.all("queue")).filter((i) => i.key.startsWith(`${S.pkg.id}:`));
      S.queued = items.length;
      renderStatus();
      if (!items.length) break;
      const it = items[0];
      try {
        await post({
          a: "put",
          kind: it.kind,
          file: it.file,
          target: it.target,
          audio: await blobBase64(it.blob),
          meta: it.meta,
        });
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

function sessionSegs(si) {
  return S.seq.filter((s) => s.si === si);
}

function waiting(seg) {
  return seg.mode === "playback" && !S.avail.has(seg.play);
}

function openSession(si) {
  S.session = si;
  const segs = sessionSegs(si);
  const first = segs.find((s) => !S.done.has(keyOf(s)) && !waiting(s));
  if (first) goto(S.seq.indexOf(first));
  else if (segs.every((s) => S.done.has(keyOf(s)))) goto(S.seq.indexOf(segs[0]));
  else showEnd();
}

function goto(i) {
  S.cur = i;
  S.session = S.seq[i].si;
  S.take = null;
  S.view = "seg";
  render();
  window.scrollTo(0, 0);
}

function goNext() {
  const next = S.seq.find((s, i) => i > S.cur && s.si === S.session && !S.done.has(keyOf(s)));
  if (next) goto(S.seq.indexOf(next));
  else showEnd();
}

function showEnd() {
  S.view = "end";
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

async function fetchClip(file) {
  if (!S.clips.has(file)) {
    const out = await post({ a: "clip", file });
    S.clips.set(file, Uint8Array.from(atob(out.audio), (c) => c.charCodeAt(0)).buffer);
  }
  return S.clips.get(file).slice(0);
}

async function record(seg) {
  let mic;
  try {
    mic = await ensureMic();
  } catch (err) {
    S.take = { state: "error", msg: t("mic_denied") };
    return render();
  }
  let raw;
  let autoStopped = 0;
  if (seg.mode === "playback") {
    S.take = { state: "fetching" };
    render();
    const clip = await fetchClip(seg.play);
    await mic.start();
    S.take = { state: "playing" };
    render();
    await sleep(PRE_PLAY_S * 1000);
    await mic.play(clip);
    await sleep(POST_PLAY_S * 1000);
    raw = await mic.stop();
  } else {
    await mic.start();
    const t0 = performance.now();
    S.take = { state: "recording" };
    render();
    mic.onMeter = (v) => {
      const bar = document.getElementById("meter");
      if (bar) bar.style.width = `${Math.min(100, Math.max(0, (20 * Math.log10(v + 1e-6) + 60) * (100 / 60)))}%`;
    };
    const timer = setInterval(() => {
      const s = Math.floor((performance.now() - t0) / 1000);
      const label = document.getElementById("timer");
      if (label) label.textContent = t("recording", { s });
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
    raw = await mic.stop();
  }
  await analyse(seg, raw, mic.rate, autoStopped);
}

async function analyse(seg, raw, rate, autoStopped) {
  const key = keyOf(seg);
  S.attempts.set(key, (S.attempts.get(key) || 0) + 1);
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
    const blob = wavBlob(raw, rate);
    const failed = results.filter((r) => r.ok === false);
    if (failed.length && failed.every((r) => WORDING.has(r.k))) S.wordingFails.set(key, (S.wordingFails.get(key) || 0) + 1);
    S.take = {
      state: "result",
      blob,
      url: URL.createObjectURL(blob),
      rate,
      stats,
      texts,
      results,
      autoStopped,
      pass: results.every((r) => r.ok !== false),
    };
  } catch (err) {
    S.take = { state: "error", msg: t("error", { msg: err.message }) };
  }
  render();
}

async function accept(seg, vouched = false) {
  const tk = S.take;
  const key = keyOf(seg);
  const p = S.pkg;
  const meta = {
    version: VERSION,
    package: p.id,
    set: p.set,
    recorder: p.recorder,
    file: seg.file,
    kind: seg.mode === "companion" ? "companion" : "take",
    for_recorder: seg.mode === "companion" ? p.partner.id : undefined,
    card: seg.card,
    segment: seg.segment,
    say: seg.say,
    played: seg.play,
    rate: tk.rate,
    asr: p.asr,
    stats: tk.stats,
    texts: tk.texts,
    results: tk.results,
    confirmed: seg.confirm ? true : undefined,
    vouched: vouched || undefined,
    attempts: S.attempts.get(key),
    device: S.mic.device(),
    recorded_at: new Date().toISOString(),
  };
  await store.put("queue", {
    key: storeKey(key),
    kind: meta.kind,
    file: seg.file,
    target: meta.for_recorder,
    blob: tk.blob,
    meta,
  });
  await store.put("stats", { key: storeKey(key), stats: tk.stats });
  S.stats.set(key, tk.stats);
  S.done.add(key);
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
  return el(
    "header",
    {},
    busy ? el("span") : el("button", { class: "link", onclick: () => ((S.view = "home"), (S.take = null), render()) }, t("home")),
    el("span", { id: "upload", class: "pill" }),
  );
}

function renderHome() {
  const p = S.pkg;
  mount(
    header(),
    el("h1", {}, t("hello", { name: p.name })),
    el("p", {}, t("intro")),
    el("ul", { class: "tips" }, S.L.tips.map((x) => el("li", {}, x))),
    el("p", { id: "model", class: "status" }),
    p.sessions.map((s, si) => {
      const segs = sessionSegs(si);
      const done = segs.filter((x) => S.done.has(keyOf(x))).length;
      const finished = done === segs.length;
      return el(
        "section",
        { class: "session" },
        el("h2", {}, s.title),
        s.intro ? el("p", { class: "muted" }, s.intro) : null,
        el("p", { class: "muted" }, `${t("minutes", { m: s.minutes })} · ${t("count", { done, total: segs.length })}`),
        el("div", { class: "bar" }, el("div", { style: `width:${(100 * done) / segs.length}%` })),
        el(
          "button",
          { class: finished ? "secondary" : "primary", onclick: () => openSession(si) },
          finished ? t("redo_any") : done ? t("resume") : t("start"),
        ),
      );
    }),
  );
  renderModel();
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
    if (waiting(seg)) {
      return [el("p", { class: "note" }, t("wait_partner", { partner: S.pkg.partner.name })), el("button", { class: "primary", onclick: goNext }, t("next"))];
    }
    const playback = seg.mode === "playback";
    return [
      el("button", { class: "record", onclick: () => record(seg) }, playback ? t("play_start") : t("record")),
      el("p", { class: "muted" }, playback ? t("play_hint") : t("record_hint")),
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
  if (["fetching", "playing", "analysing", "waiting_model"].includes(tk.state)) {
    const label = { fetching: "fetching", playing: "playing", analysing: "analyzing", waiting_model: "waiting_model" }[tk.state];
    return [el("p", { class: "busy-text" }, t(label)), tk.state === "waiting_model" ? el("p", { id: "model", class: "status" }) : null];
  }
  if (tk.state === "error") {
    return [el("p", { class: "note bad" }, tk.msg), el("button", { class: "primary", onclick: () => ((S.take = null), render()) }, t("retake"))];
  }
  const verdict = el("p", { class: `verdict ${tk.pass ? "ok" : "bad"}` }, tk.pass ? t("pass") : t("fail"));
  const retake = (cls) => el("button", { class: cls, onclick: () => ((S.take = null), render()) }, t("retake"));
  const canVouch = !tk.pass && (S.wordingFails.get(keyOf(seg)) || 0) >= VOUCH_AFTER && tk.results.filter((r) => r.ok === false).every((r) => WORDING.has(r.k));
  const buttons = !tk.pass
    ? [retake("primary"), canVouch ? el("button", { class: "secondary", onclick: () => accept(seg, true) }, t("vouch")) : null]
    : seg.confirm
      ? [el("p", { class: "confirm" }, seg.confirm), el("button", { class: "primary", onclick: () => accept(seg) }, t("yes_next")), retake("secondary")]
      : [el("button", { class: "primary", onclick: () => accept(seg) }, t("next")), retake("secondary")];
  return [
    verdict,
    tk.autoStopped ? el("p", { class: "muted" }, t("auto_stopped", { s: tk.autoStopped })) : null,
    resultList(tk.results),
    el("audio", { controls: true, src: tk.url, preload: "auto" }),
    buttons,
  ];
}

function renderSeg() {
  const seg = S.seq[S.cur];
  const segs = sessionSegs(seg.si);
  const pos = segs.indexOf(seg) + 1;
  const prev = segs[pos - 2];
  mount(
    header(),
    el("p", { class: "muted" }, `${S.pkg.sessions[seg.si].title} · ${pos}/${segs.length}`, S.done.has(keyOf(seg)) ? ` · ${t("finished")}` : ""),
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
    el("div", { class: "controls" }, controls(seg)),
    prev && (!S.take || ["result", "error"].includes(S.take.state))
      ? el("button", { class: "link", onclick: () => goto(S.seq.indexOf(prev)) }, `← ${t("back")}`)
      : null,
  );
  renderModel();
  renderStatus();
}

function renderEnd() {
  const segs = sessionSegs(S.session);
  const pending = segs.filter((s) => !S.done.has(keyOf(s)));
  const allDone = S.seq.every((s) => S.done.has(keyOf(s)));
  mount(
    header(),
    pending.length
      ? [
          el("h2", {}, t("pending_title", { n: pending.length, partner: S.pkg.partner.name })),
          el("p", {}, t("pending_body")),
          el(
            "button",
            {
              class: "primary",
              onclick: async () => {
                await refresh();
                openSession(S.session);
              },
            },
            t("check_again"),
          ),
        ]
      : [el("h2", {}, allDone ? t("all_done") : t("session_done")), el("button", { class: "primary", onclick: () => ((S.view = "home"), render()) }, t("home"))],
  );
  renderStatus();
}

function render() {
  if (S.view === "home") renderHome();
  else if (S.view === "seg") renderSeg();
  else renderEnd();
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
  S.seq = S.pkg.sessions.flatMap((s, si) => s.segments.map((seg) => ({ ...seg, si })));
  startWorker();
  S.modelReady.catch(() => {});
  try {
    for (const row of await store.all("stats")) {
      if (row.key.startsWith(`${S.pkg.id}:`)) S.stats.set(row.key.slice(S.pkg.id.length + 1), row.stats);
    }
    for (const row of await store.all("queue")) {
      if (row.key.startsWith(`${S.pkg.id}:`)) S.done.add(row.key.slice(S.pkg.id.length + 1));
    }
  } catch (err) {
    console.warn("local storage unavailable", err);
  }
  try {
    await refresh();
  } catch (err) {
    console.warn("server list failed", err);
  }
  render();
  pump();
}

window.addEventListener("beforeunload", (e) => {
  if (S.queued) {
    e.preventDefault();
    e.returnValue = t("leave_warn");
  }
});

window.addEventListener("hashchange", () => location.reload());

boot();

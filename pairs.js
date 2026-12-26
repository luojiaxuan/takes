// Paired reading from one public link. The package (p/<id>.bin, key in the link's fragment) holds
// the consent text, the card groups and the receiver's address. After agreeing, a person is
// handed one free group by the receiver, records each card, hears it back, and the card is uploaded
// as a 16-bit WAV at the browser's rate with a JSON record. Takes wait in IndexedDB until the upload succeeds, so a closed page loses nothing saved;
// they are kept as bytes, since WebKit refuses to store a Blob there in a private window.

import { Mic, wavBlob } from "./lib/audio.js";
import { store } from "./lib/store.js";

const VERSION = "2026-12-26.1";
const RETRY_S = [5, 15, 60];
const PROCESSING = ["echoCancellation", "noiseSuppression", "autoGainControl", "voiceIsolation"];

const T = {
  loading: "正在加载……",
  link: "链接不完整或已经失效，请找发给你链接的人。",
  network: "连不上服务器，检查一下网络再试。",
  retry: "重试",
  name: "名字或昵称（别和别人重名，换设备时填同一个就能接着录）",
  gender: "性别（可选）",
  genders: [["", "不填"], ["female", "女"], ["male", "男"], ["other", "其他"]],
  native: "母语或方言",
  openreview: "OpenReview 主页链接或 ID（可选）",
  start: "开始",
  why: "这是在做什么",
  how: "怎么录",
  help: "这是在做什么？怎么录？",
  check: "放完再保存。光听声音，能听出是卡上的意思吗？听得出就保存，听不出就重新录。",
  gateNeed: "勾选同意并填上名字。",
  claiming: "正在分配题目……",
  full: "题目已经分完了，谢谢你愿意参加。",
  progress: ({ i, n, d }) => `第 ${i} / ${n} 张 · 已完成 ${d} 张，还差 ${n - d} 张`,
  code: ({ rid }) => ` · 代号 ${rid}`,
  to: "发给：",
  say: "照着念",
  record: "开始录音",
  stop: "停止录音",
  again: "重新录音",
  opening: "正在打开麦克风……",
  recording: ({ s }) => `录音中 ${s} 秒`,
  clipped: "有爆音，离麦克风远一点再录一遍。",
  silent: "好像没录到声音，检查一下麦克风再录。",
  noPause: "没听到“／”那里的停顿。念到那里停久一点，心里数一拍，也别用“嗯”“呃”填，再录一遍。",
  saved: "这张已经保存。想重录的话点“重新录音”。",
  save: "保存，下一张",
  prev: "上一张",
  next: "下一张",
  skip: "先跳过，最后再录",
  back: ({ n }) => `后面的都录完了，现在补前面跳过的 ${n} 张，补完就结束，其他的不用重录。`,
  queued: ({ n }) => `还有 ${n} 条在上传`,
  retryIn: ({ s }) => `上传失败，${s} 秒后重试`,
  uploaded: "都已上传",
  done: ({ rid }) => `全部录完了，谢谢。你的代号是 ${rid}，要删除数据时把代号告诉发你链接的人。`,
  wait: "还有录音没传完，先别关这个页面。",
  mic: "无法使用麦克风。允许麦克风权限后再点一次录音。",
  notSaved: "这张没存下来。换个浏览器打开链接再试，别用无痕模式。",
};

const S = {
  pkg: null,
  session: null,
  cards: [],
  own: new Set(),
  queuedFiles: new Set(),
  takes: {},
  shown: {},
  cur: 0,
  mic: null,
  opening: false,
  rec: null,
  view: "loading",
  error: "",
  gateErr: "",
  queued: 0,
  retryIn: 0,
  failures: 0,
  pumping: false,
  wrapped: false,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t = (k, p = {}) => (typeof T[k] === "function" ? T[k](p) : T[k]);
const now = () => new Date().toISOString();
const sessionKey = () => `pairs:${S.pkg.id}`;
const introKey = () => `pairs:${S.pkg.id}:intro-tone`;
const queueKey = (file) => `${S.pkg.id}:${S.session.rid}:${file}`;
const isDone = (id) => S.own.has(id) || S.queuedFiles.has(id);

function el(tag, props, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = v;
    else if (k === "value") node.value = v;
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

// The id is derived from the name, so the same name continues on another device.
async function recorderId(name) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name.trim()));
  return [...new Uint8Array(digest)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function post(body) {
  const res = await fetch(S.pkg.endpoint, {
    method: "POST",
    body: JSON.stringify({ recorder: S.session.rid, set: S.pkg.set, ...body }),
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

// ---- groups and uploads ----

// One free group, from the lowest round and tier that still has one; the groups of a tier
// together cover every item. A group is claimed as one id; its cards are <group>-01, <group>-02,
// ..., which the receiver maps back to the claim.
async function claimGroup(taken) {
  const first = Math.min(S.pkg.rounds.length - 1, Math.floor(taken / S.pkg.rounds[0].flat().length));
  const order = [...S.pkg.rounds.keys()].slice(first).concat([...S.pkg.rounds.keys()].slice(0, first));
  const p = S.session.profile;
  for (const r of order) {
    for (const tier of S.pkg.rounds[r]) {
      const units = tier.map((g) => [g]);
      const out = await post({ a: "claim", category: S.pkg.category, units, n: 1, profile: { name: p.name, gender: p.gender } });
      if (out.claimed.length) return out.claimed[0];
    }
  }
  return null;
}

async function begin() {
  S.view = "claiming";
  S.error = "";
  render();
  try {
    const out = await post({ a: "list" });
    const mine = out.groups[S.pkg.category] || [];
    const gid = mine.length ? mine[mine.length - 1][0] : await claimGroup(out.taken[S.pkg.category] || 0);
    if (!gid) {
      S.view = "full";
      return render();
    }
    S.cards = S.pkg.groups[gid];
    for (const f of out.own) S.own.add(f);
  } catch (err) {
    console.warn(err);
    S.view = "neterror";
    return render();
  }
  for (const it of await store.all("queue")) if (it.key.startsWith(queueKey(""))) S.queuedFiles.add(it.file);
  const next = S.cards.findIndex((id) => !isDone(id));
  S.cur = next < 0 ? 0 : next;
  S.view = next < 0 ? "done" : "card";
  render();
  pump();
}

async function pump() {
  if (S.pumping) return;
  S.pumping = true;
  try {
    for (;;) {
      const items = (await store.all("queue")).filter((i) => i.key.startsWith(queueKey("")));
      S.queued = items.length;
      renderStatus();
      if (!items.length) break;
      const it = items[0];
      try {
        await post({ a: "put", file: it.file, card_done: it.card_done, audio: bytesBase64(it.audio), meta: it.meta });
        await store.del("queue", it.key);
        S.own.add(it.file);
        S.queuedFiles.delete(it.file);
        S.failures = 0;
      } catch (err) {
        console.warn("upload failed", err);
        S.retryIn = RETRY_S[Math.min(S.failures++, RETRY_S.length - 1)];
        renderStatus();
        await sleep(S.retryIn * 1000);
        S.retryIn = 0;
      }
    }
  } finally {
    S.pumping = false;
    renderStatus();
    if (S.view === "done") render();
  }
}

// ---- consent ----

async function agree(form) {
  const doc = S.pkg.consent.zh;
  const choices = {};
  for (const box of form.querySelectorAll("input[type=checkbox]")) choices[box.value] = box.checked;
  const profile = {
    name: form.querySelector("#name").value.trim(),
    gender: form.querySelector("#gender").value,
    native_language: form.querySelector("#native").value.trim(),
    openreview: form.querySelector("#openreview").value.trim(),
  };
  if (doc.items.some((i) => i.required && !choices[i.id]) || !profile.name) {
    S.gateErr = t("gateNeed");
    return render();
  }
  S.session = {
    rid: await recorderId(profile.name),
    profile,
    consent: { version: S.pkg.consent.version, document: doc, choices, agreed_at: now() },
  };
  localStorage.setItem(sessionKey(), JSON.stringify(S.session));
  localStorage.setItem(introKey(), "read");
  ensureMic().catch(() => {});
  scrollTo(0, 0);
  await begin();
}

// ---- recording ----

// Opening the microphone takes about a second; the page asks for it when the person agrees, and a
// card's recording starts only once it is open, so the first words of a take are never cut.
async function ensureMic() {
  if (!S.mic) S.mic = await (S.micOpening ??= Mic.open().finally(() => (S.micOpening = null)));
  return S.mic;
}

// A card with a "／" is about the pause there: a take without one is read again, and after RETAKES takes it can be
// saved as it is, so a noisy room never blocks anyone.
const PAUSE_MS = 200;
const RETAKES = 3;
const RUMBLE_HZ = 75;

function pauseShare(shown) {
  const [before, after] = shown.split("／").map((x) => x.replace(/[^\p{L}\p{N}]/gu, "").length);
  return after === undefined ? null : before / (before + after);
}

// Room rumble below the voice can be as loud as quiet speech and fill a pause. Fourth-order Butterworth high-pass.
function withoutRumble(raw, rate) {
  const w = (2 * Math.PI * RUMBLE_HZ) / rate;
  let x = raw;
  for (const q of [0.5412, 1.3066]) {
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    const a1 = (-2 * Math.cos(w)) / a0;
    const a2 = (1 - alpha) / a0;
    const b0 = (1 + Math.cos(w)) / 2 / a0;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = b0 * (x[i] - 2 * x1 + x2) - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x[i];
      y2 = y1; y1 = v;
      y[i] = v;
    }
    x = y;
  }
  return x;
}

// The longest silence near the place `share` of the way through the speech, in ms, from the energy of 10 ms frames.
function pauseAt(recorded, rate, share) {
  const raw = withoutRumble(recorded, rate);
  const hop = Math.floor(rate / 100);
  const rms = [];
  for (let i = 0; i + hop <= raw.length; i += hop) {
    let sum = 0;
    for (let k = i; k < i + hop; k++) sum += raw[k] * raw[k];
    rms.push(Math.sqrt(sum / hop));
  }
  const smooth = rms.map((v, i) => ((rms[i - 1] ?? 0) + v + (rms[i + 1] ?? 0)) / 3);
  const sorted = [...smooth].sort((a, b) => a - b);
  const low = sorted[Math.floor(0.1 * sorted.length)];
  const high = sorted[Math.floor(0.95 * sorted.length)];
  const threshold = 1.8 * low < 0.25 * high ? Math.max(0.06 * high, 1.8 * low) : 0.12 * high;
  const first = smooth.findIndex((v) => v > threshold);
  const last = smooth.findLastIndex((v) => v > threshold);
  const gaps = [];
  for (let i = first; i < last; i++) {
    if (smooth[i] > threshold) continue;
    let j = i;
    while (smooth[j] <= threshold) j++;
    if (j - i >= 8) gaps.push([i, j]);
    i = j;
  }
  const speech = last - first - gaps.reduce((n, [i, j]) => n + j - i, 0);
  let longest = 0;
  let quiet = 0;
  for (const [i, j] of gaps) {
    if (Math.abs((i - first - quiet) / speech - share) < 0.18) longest = Math.max(longest, j - i);
    quiet += j - i;
  }
  return longest * 10;
}

async function toggleRecord() {
  if (S.rec) return S.rec.stop();
  if (S.opening) return;
  let mic;
  document.getElementById("audio")?.pause();
  S.opening = true;
  render();
  try {
    mic = await ensureMic();
  } catch (err) {
    S.opening = false;
    S.error = t("mic");
    return render();
  }
  S.opening = false;
  S.error = "";
  await mic.start();
  const t0 = performance.now();
  let stop;
  const stopped = new Promise((resolve) => {
    stop = resolve;
    setTimeout(resolve, S.pkg.max_s * 1000);
  });
  S.rec = { stop };
  render();
  mic.onMeter = (v) => {
    const bar = document.getElementById("meter");
    if (bar) bar.style.width = `${Math.min(100, Math.max(0, (20 * Math.log10(v + 1e-6) + 60) * (100 / 60)))}%`;
  };
  const timer = setInterval(() => {
    const label = document.getElementById("timer");
    if (label) label.textContent = t("recording", { s: Math.floor((performance.now() - t0) / 1000) });
  }, 250);
  await stopped;
  clearInterval(timer);
  mic.onMeter = null;
  const raw = await mic.stop();
  S.rec = null;
  let peak = 0;
  for (const v of raw) peak = Math.max(peak, Math.abs(v));
  const id = S.cards[S.cur];
  const prev = S.takes[id];
  if (prev) URL.revokeObjectURL(prev.url);
  const blob = wavBlob(raw, mic.rate);
  const share = pauseShare(S.pkg.cards[id].shown);
  S.takes[id] = {
    blob,
    url: URL.createObjectURL(blob),
    duration_s: raw.length / mic.rate,
    rate: mic.rate,
    peak,
    pause_ms: share === null ? null : pauseAt(raw, mic.rate, share),
    played: false,
    attempts: (prev ? prev.attempts : 0) + 1,
    recorded_at: now(),
  };
  render();
  // Some browsers refuse to start playback on their own; the player is there to press.
  document.getElementById("audio").play().catch(() => {});
}

async function save() {
  const id = S.cards[S.cur];
  const take = S.takes[id];
  const card = S.pkg.cards[id];
  const s = S.session;
  const device = S.mic.device();
  const meta = {
    page_version: VERSION,
    package: S.pkg.id,
    set: S.pkg.set,
    items_file: S.pkg.items_file,
    recorder: s.rid,
    card: id,
    item: card.item,
    reading: card.reading,
    group: id.split("-")[0],
    sentence: card.sentence,
    shown: card.shown,
    cue: card.cue,
    situation: card.situation,
    played: take.played,
    duration_s: take.duration_s,
    sample_rate: take.rate,
    peak: take.peak,
    pause_ms: take.pause_ms,
    attempts: take.attempts,
    shown_at: S.shown[id],
    recorded_at: take.recorded_at,
    saved_at: now(),
    device: { label: device.label, settings: device.settings, ua: device.ua, processing_on: PROCESSING.filter((k) => device.settings[k] === true) },
    consent: s.consent,
    profile: { gender: s.profile.gender, native_language: s.profile.native_language, openreview: s.profile.openreview },
  };
  try {
    await store.put("queue", { key: queueKey(id), file: id, card_done: true, audio: await take.blob.arrayBuffer(), meta });
  } catch (err) {
    console.warn("not saved", err);
    S.error = t("notSaved");
    return render();
  }
  S.error = "";
  S.queuedFiles.add(id);
  localStorage.setItem(introKey(), "read");
  URL.revokeObjectURL(take.url);
  delete S.takes[id];
  pump();
  const next = S.cards.findIndex((x, i) => i > S.cur && !isDone(x));
  const any = S.cards.findIndex((x) => !isDone(x));
  if (any < 0) S.view = "done";
  else S.cur = next < 0 ? any : next;
  if (next < 0) S.wrapped = true;
  scrollTo(0, 0);
  render();
}

function go(delta) {
  if (S.rec) return;
  S.cur = Math.max(0, Math.min(S.cards.length - 1, S.cur + delta));
  S.error = "";
  scrollTo(0, 0);
  render();
}

// ---- views ----

const mount = (...kids) => document.getElementById("main").replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));

function statusText() {
  if (S.retryIn) return t("retryIn", { s: S.retryIn });
  if (S.queued) return t("queued", { n: S.queued });
  return t("uploaded");
}

function renderStatus() {
  const node = document.getElementById("status");
  if (node) {
    node.textContent = statusText();
    node.className = "pill" + (S.retryIn ? " warn" : S.queued ? " busy" : "");
  }
}

function header() {
  const done = S.cards.filter(isDone).length;
  return el("header", null,
    el("span", { class: "muted" }, S.cards.length ? t("progress", { i: S.cur + 1, n: S.cards.length, d: done }) + t("code", { rid: S.session.rid }) : ""),
    done ? el("span", { id: "status", class: "pill" }, statusText()) : null);
}

function intro() {
  const { why, steps, note } = S.pkg.terms;
  return [
    el("div", { class: "label" }, t("why")), el("p", null, why),
    el("div", { class: "label" }, t("how")), el("ol", null, steps.map((s) => el("li", null, s))), el("p", null, note),
  ];
}

function renderGate() {
  const doc = S.pkg.consent.zh;
  const form = el("form", { onsubmit: (e) => { e.preventDefault(); agree(form); } },
    el("h1", null, S.pkg.terms.title),
    el("div", { class: "card intro" }, intro()),
    el("div", { class: "card consent" }, doc.text.map((p) => el("p", null, p))),
    doc.items.map((item) => el("label", { class: "check" }, el("input", { type: "checkbox", value: item.id }), el("span", null, item.text))),
    el("label", { class: "field" }, el("div", { class: "label" }, t("name")), el("input", { type: "text", id: "name", autocomplete: "nickname" })),
    el("label", { class: "field" }, el("div", { class: "label" }, t("gender")),
      el("select", { id: "gender" }, T.genders.map(([v, label]) => el("option", { value: v }, label)))),
    el("label", { class: "field" }, el("div", { class: "label" }, t("native")), el("input", { type: "text", id: "native", value: "普通话" })),
    el("label", { class: "field" }, el("div", { class: "label" }, t("openreview")), el("input", { type: "text", id: "openreview", autocomplete: "off", placeholder: "~San_Zhang1" })),
    S.gateErr ? el("p", { class: "note bad" }, S.gateErr) : null,
    el("div", { class: "controls" }, el("button", { class: "primary", type: "submit", id: "start" }, t("start"))));
  mount(form);
}

function renderCard() {
  const id = S.cards[S.cur];
  const card = S.pkg.cards[id];
  const take = S.takes[id];
  S.shown[id] ??= now();
  const recording = Boolean(S.rec);
  const noPause = take && take.pause_ms !== null && take.pause_ms < PAUSE_MS;
  const again = noPause && take.attempts < RETAKES;
  const warn = take ? [take.peak >= 0.999 && t("clipped"), take.peak < 0.01 ? t("silent") : noPause && t("noPause")].filter(Boolean) : [];
  mount(
    header(),
    el("details", { class: "intro", open: !localStorage.getItem(introKey()) }, el("summary", null, t("help")), intro()),
    S.wrapped && !isDone(id) ? el("p", { class: "note", id: "back" }, t("back", { n: S.cards.filter((x) => !isDone(x)).length })) : null,
    el("div", { class: "card" },
      el("p", { class: "muted" }, t("to") + card.recipient),
      el("p", { class: "scenario" }, card.situation),
      el("div", { class: "say" }, el("div", { class: "label" }, t("say")), el("p", { class: "line", id: "sentence" }, card.shown)),
      el("p", { class: "muted" }, card.cue)),
    el("div", { class: "controls" },
      el("button", { class: "record" + (recording ? " on" : ""), id: "record", disabled: S.opening, onclick: toggleRecord },
        S.opening ? t("opening") : recording ? t("stop") : take || isDone(id) ? t("again") : t("record")),
      recording ? [el("div", { class: "meter" }, el("div", { id: "meter" })), el("p", { class: "busy-text", id: "timer" }, t("recording", { s: 0 }))] : null),
    S.error ? el("p", { class: "note bad" }, S.error) : null,
    !take && !recording && isDone(id) ? el("p", { class: "note" }, t("saved")) : null,
    take && !recording
      ? [
          el("audio", {
            id: "audio",
            controls: true,
            src: take.url,
            onended: () => {
              take.played = true;
              document.getElementById("save").disabled = again;
            },
          }),
          warn.map((w) => el("p", { class: "note bad" }, w)),
          el("p", { class: "muted" }, t("check")),
        ]
      : null,
    el("div", { class: "controls" },
      take && !recording ? el("button", { class: "primary", id: "save", disabled: again || !take.played, onclick: save }, t("save")) : null,
      el("div", { class: "row" },
        el("button", { class: "secondary", id: "prev", disabled: recording || S.cur === 0, onclick: () => go(-1) }, t("prev")),
        el("button", { class: "secondary", id: "next", disabled: recording || S.cur === S.cards.length - 1, onclick: () => go(1) }, t(isDone(id) ? "next" : "skip")))),
  );
}

function render() {
  if (S.view === "loading") return mount(el("p", { class: "muted" }, t("loading")));
  if (S.view === "error") return mount(el("p", { class: "note bad" }, t("link")));
  if (S.view === "gate") return renderGate();
  if (S.view === "claiming") return mount(el("p", { class: "muted" }, t("claiming")));
  if (S.view === "neterror") return mount(el("p", { class: "note bad" }, t("network")), el("div", { class: "controls" }, el("button", { class: "primary", onclick: begin }, t("retry"))));
  if (S.view === "full") return mount(el("p", { class: "note" }, t("full")));
  if (S.view === "done")
    return mount(header(), el("div", { class: "card", id: "done" }, el("p", null, t("done", { rid: S.session.rid })), S.queued ? el("p", { class: "note bad" }, t("wait")) : null));
  renderCard();
}

async function init() {
  render();
  try {
    S.pkg = await loadPackage();
  } catch (err) {
    S.view = "error";
    return render();
  }
  document.title = S.pkg.terms.title;
  S.session = JSON.parse(localStorage.getItem(sessionKey()) || "null");
  if (S.session) return begin();
  S.view = "gate";
  render();
}

addEventListener("beforeunload", (e) => {
  if (S.queued || S.rec) e.preventDefault();
});

init();

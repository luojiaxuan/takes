// Listening questionnaire from one public link. The package (p/<id>.bin, key in the link's fragment) holds the texts, the tasks and
// the receiver's address; each clip is an encrypted file in p/<id>/. A person gives a name and is handed one free task by the receiver,
// hears each clip to the end, and answers. Answers are kept in localStorage and uploaded as one JSON record per task and device,
// alongside a silent WAV because the receiver stores recordings. Practice clips in `told` show the right answer and the reason once answered.
// A link that ends in ".test" lets one pick any task, and its answers go
// to a set of their own.

const VERSION = "2027-01-01.1";
const CATEGORY = { B: "turn_end", A: "interrupt", C: "context" };
const ORDER = ["B", "A", "C"];
const UPLOAD_EVERY = 10;
const UPLOAD_IDLE_S = 45;
const RETRY_S = [5, 15, 60];
const BEFORE_MARK_S = 3;
const SIDES_RIGHT = 3;
const SILENT_WAV = "UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==";

const main = document.getElementById("main");
const audio = document.getElementById("audio");
const by = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const read = (key) => JSON.parse(localStorage.getItem(key) || "null");
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));

let pkg, key, test, session;
let part, steps, records;
let at = -1, heard = 0, shownAt = 0, plays = 0, ready = false;

// ---- package and clips ----

function b64urlBytes(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function open(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  const sealed = new Uint8Array(await res.arrayBuffer());
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(0, 12) }, key, sealed.slice(12));
}

async function loadPackage() {
  const [id, secret, mode] = location.hash.slice(1).split(".");
  key = await crypto.subtle.importKey("raw", b64urlBytes(secret), "AES-GCM", false, ["decrypt"]);
  pkg = JSON.parse(new TextDecoder().decode(await open(`p/${id}.bin`, { cache: "no-cache" })));
  test = mode === "test";
}

const clips = new Map();
function clipUrl(clip) {
  if (!clips.has(clip)) {
    const entry = { url: null };
    entry.promise = open(`p/${pkg.id}/${clip}.bin`).then((mp3) => (entry.url = URL.createObjectURL(new Blob([mp3], { type: "audio/mpeg" }))));
    entry.promise.catch(() => clips.delete(clip));
    clips.set(clip, entry);
  }
  return clips.get(clip);
}

// The next clips are fetched ahead; of the rest only the one before stays in memory.
function fetchAhead() {
  const near = steps.slice(Math.max(0, at - 1), at + 4).filter((s) => s.clip).map((s) => s.clip);
  for (const clip of near) clipUrl(clip).promise.catch(() => {});
  for (const [clip, entry] of clips) {
    if (!near.includes(clip) && entry.url) {
      URL.revokeObjectURL(entry.url);
      clips.delete(clip);
    }
  }
}

// ---- the receiver ----

const setName = () => pkg.set + (test ? "-test" : "");
const sessionKey = () => `rate:${pkg.id}:${setName()}`;
const recordsKey = () => `${sessionKey()}:${session.rid}:${session.task}`;
const sentKey = () => `${recordsKey()}:sent`;

async function post(body) {
  const res = await fetch(pkg.endpoint, { method: "POST", body: JSON.stringify({ recorder: session.rid, set: setName(), ...body }) });
  const out = await res.json();
  if (!out.ok) throw new Error(out.error || "server");
  return out;
}

// The id is derived from the name, the same way as on the recording page.
async function idOf(name) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name.trim()));
  return [...new Uint8Array(digest)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const tasksOf = (p) => Object.keys(pkg.tasks).filter((t) => pkg.tasks[t].part === p);

// Parts a person can still be given, the one with the most free tasks first. Whoever has recorded items does only C, whoever does two
// parts does them in ORDER, and C, which recorders can do too, goes to others only when nothing else is free.
function choices(listing, after) {
  const free = (p) => tasksOf(p).length - listing.taken[CATEGORY[p]];
  const open = ORDER.slice(ORDER.indexOf(after) + 1).filter((p) => free(p) > 0 && (p === "C" || !session.recorded));
  return open.sort((a, b) => (a === "C") - (b === "C") || free(b) - free(a));
}

async function claim(parts) {
  for (const p of parts) {
    const profile = { name: session.name, gender: "" };
    const out = await post({ a: "claim", category: CATEGORY[p], units: tasksOf(p).map((t) => [t]), n: 1, profile });
    if (out.claimed.length) return out.claimed[0];
  }
  return null;
}

const holds = (listing) => ORDER.flatMap((p) => listing.groups[CATEGORY[p]].flat());

// A request can fail on the way, and a claim can go through with its answer lost.
async function insist(attempt) {
  for (const wait of [2, 5, 10]) {
    try {
      return await attempt();
    } catch (error) {
      console.warn(error);
      await sleep(wait * 1000);
    }
  }
  return attempt();
}

// The task this person holds besides the ones in `known`, or a new one from a part after the last known. A task on which nothing was
// uploaded for three days is given away by the receiver.
const obtain = (known) => insist(async () => {
  const listing = await post({ a: "list" });
  return holds(listing).filter((t) => !known.includes(t)).at(-1) || claim(choices(listing, known.at(-1)?.[0]));
});

// Answers stay on the device they were given on, so a name that holds a task elsewhere is either a second device or a second person.
async function begin() {
  if (session.task && read(recordsKey())) return start(session.task);
  message("正在分配任务，可能要十几秒……");
  try {
    if (!session.mine && holds(await insist(() => post({ a: "list" }))).length) {
      message("这个名字已经领过任务了。如果是你换了设备，之前的进度带不过来，最好回到原来那台接着做，在这里要从头开始。如果不是你，换个名字就行。", ["是我，在这里从头做", () => {
        session.mine = true;
        begin();
      }]);
      main.firstChild.insertAdjacentHTML("beforeend", ` <button id="other">不是我，换个名字</button>`);
      return (by("other").onclick = gate);
    }
    session.mine = true;
    write(sessionKey(), session);
    const task = await obtain([]);
    if (!task) return message("任务已经分完了，谢谢你愿意帮忙。");
    start(task);
  } catch (error) {
    console.warn(error);
    message("连不上服务器，检查一下网络再试。", ["重试", begin]);
  }
}

function start(task) {
  session.task = task;
  session.tasks = [...new Set([...(session.tasks || []), task])];
  write(sessionKey(), session);
  part = pkg.parts[pkg.tasks[task].part];
  steps = [{ intro: true }, ...pkg.tasks[task].practice.map((clip) => ({ clip, practice: true })), ...pkg.tasks[task].clips.map((clip) => ({ clip }))];
  records = {};
  at = -1;
  save();
  draw();
  if (unsent()) push();
}

// ---- answers ----

// The later record of a clip wins, so a second tab never takes a newer answer away.
function merge(other) {
  for (const [clip, record] of Object.entries(other)) if (!records[clip] || record.at > records[clip].at) records[clip] = record;
}
function save() {
  merge(read(recordsKey()) || {});
  if (Object.keys(records).length) write(recordsKey(), records);
}
function put(clip, change) {
  save();
  records[clip] = { ...records[clip], ...change, at: new Date().toISOString() };
  save();
  later();
}
const answered = (clip) => part.questions.every((q) => records[clip]?.[q.id] !== undefined);
const rated = () => steps.filter((s) => s.clip);
const done = () => rated().filter((s) => answered(s.clip)).length;
const unsent = () => {
  const sent = localStorage.getItem(sentKey()) || "";
  return Object.values(records).filter((r) => r.at > sent).length;
};

let pushing = false, failures = 0, idle = null;

function later() {
  clearTimeout(idle);
  if (unsent() >= UPLOAD_EVERY || !localStorage.getItem(sentKey()) || done() === rated().length) push();
  else idle = setTimeout(push, UPLOAD_IDLE_S * 1000);
}

async function push() {
  if (pushing || !unsent()) return;
  pushing = true;
  clearTimeout(idle);
  for (let sent = false; !sent; ) {
    save();
    const newest = Object.values(records).map((r) => r.at).sort().at(-1);
    const meta = {
      page_version: VERSION, package: pkg.id, set: setName(), rater: session.rid, task: session.task, device: session.device,
      recorded: session.recorded, started_at: session.started_at, updated_at: new Date().toISOString(), ua: navigator.userAgent,
      clips: rated().length, done: done(), answers: records,
    };
    status();
    try {
      await post({ a: "put", file: `${session.task}-${session.device}`, card_done: meta.done === meta.clips, audio: SILENT_WAV, meta });
      localStorage.setItem(sentKey(), newest);
      failures = 0;
      sent = true;
    } catch (error) {
      console.warn("upload failed", error);
      failures += 1;
      status();
      await sleep(RETRY_S[Math.min(failures, RETRY_S.length) - 1] * 1000);
    }
  }
  pushing = false;
  status();
  if (unsent()) later();
}

function status() {
  const node = by("status");
  if (!node) return;
  const text = !unsent() ? "答案已经传上来了" : failures ? "答案没传上来，正在重试" : pushing ? "正在传答案……" : "已存在本机，稍后自动上传";
  node.textContent = at >= steps.length ? (!unsent() ? "答案都传上来了，可以关掉网页了。" : `${text}，先别关网页。`) : text;
  node.classList.toggle("bad", failures > 0);
  by("backup")?.toggleAttribute("hidden", !failures);
}

function download() {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify({ rater: session.rid, task: session.task, device: session.device, answers: records }, null, 1)], { type: "application/json" }));
  link.download = `${session.task}-${session.device}.json`;
  link.click();
}

// ---- views ----

function message(text, button) {
  main.innerHTML = `<section><p>${text}</p>${button ? `<button class="main" id="act">${button[0]}</button>` : ""}</section>`;
  if (button) by("act").onclick = button[1];
}

const radios = (name, legend, options) => `<fieldset><legend>${legend}</legend>${options
  .map(([value, text]) => `<label class="choice"><input type="radio" name="${name}" value="${value}">${text}</label>`).join("")}</fieldset>`;

function gate() {
  main.innerHTML = `<section><h1>听录音做选择</h1>
    <p>我们在做一个语音助手的评测，想请你听一些英文对话录音，每段听完选个答案。一共 30 到 50 分钟，可以分几次做，手机、电脑都行，要戴耳机。</p>
    ${/MicroMessenger/i.test(navigator.userAgent) ? `<p><b>先点右上角的“…”，选“在浏览器打开”再做</b>，在微信里直接做，进度容易丢。</p>` : ""}
    <p class="soft">答案只用来做研究，论文里不会出现你的名字。中途不想做了可以随时停。</p>
    <label>名字或昵称<input type="text" id="name" maxlength="40" autocomplete="off"></label>
    ${radios("recorded", "录过这个项目的题吗？", [["no", "没录过"], ["yes", "录过"]])}
    ${radios("english", "不看字幕，能听懂英文日常对话吗？", [["yes", "能"], ["no", "有点吃力"]])}
    ${test ? radios("task", "试用：选一个任务", ORDER.map((p) => [tasksOf(p)[0], pkg.parts[p].name])) : ""}
    <p class="bad" id="bad"></p>
    <button class="main" id="go">开始</button></section>`;
  const chosen = (name) => main.querySelector(`input[name=${name}]:checked`)?.value;
  by("go").onclick = async () => {
    const name = by("name").value.trim();
    if (!name || !chosen("recorded") || !chosen("english") || (test && !chosen("task"))) return (by("bad").textContent = "上面几项都要填。");
    if (chosen("english") === "no") return message("这次的录音都是英文日常对话，没有字幕，听着吃力的话就先不用做了，谢谢你愿意帮忙。", ["回到上一页", gate]);
    const rid = await idOf(name);
    session = {
      name, rid, recorded: chosen("recorded") === "yes" || pkg.recorders.includes(rid),
      device: 1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000), started_at: new Date().toISOString(),
    };
    test ? start(chosen("task")) : begin();
  };
}

function go(to) {
  audio.pause();
  at = to;
  draw();
  scrollTo(0, 0);
}
// The next clip without an answer, by way of the instructions when nothing is answered yet.
function resume(from) {
  const next = steps.findIndex((s, i) => i >= from && s.clip && !answered(s.clip));
  if (next < 0) return from ? resume(0) : go(steps.length);
  go(next === 1 ? 0 : next);
}

function beep(side) {
  const context = new AudioContext(), tone = context.createOscillator(), pan = context.createStereoPanner(), gain = context.createGain();
  pan.pan.value = side;
  gain.gain.value = 0.15;
  tone.frequency.value = 440;
  tone.connect(gain).connect(pan).connect(context.destination);
  tone.start();
  tone.stop(context.currentTime + 0.7);
  tone.onended = () => context.close();
}

function welcome() {
  const seconds = rated().reduce((sum, s) => sum + pkg.clips[s.clip][0], 0);
  const checked = !part.stereo || done() > 0;
  main.innerHTML = `<section><h1>${part.title}</h1>
    <p>一共 ${rated().length} 段录音，光听约 ${Math.round(seconds / 60)} 分钟，做完大约 ${part.minutes} 分钟，前 ${pkg.tasks[session.task].practice.length} 段是练习。</p>
    <ul>${part.tips.map((t) => `<li>${t}</li>`).join("")}
      <li>每段要从头听到尾一次才能选，之后可以重听、改答案。</li>
      <li>可以分几次做，用同一台设备的同一个浏览器打开原来的链接就能接着做，别用无痕窗口。</li>
      <li>大家都做完之前，先别和别人讨论听到的内容。</li></ul></section>
    <section><h2>先试一下耳机</h2>
      ${part.stereo ? `<p>点“放一声”，听到哪边响就点哪边，连着对 ${SIDES_RIGHT} 次就行。</p>
        <div class="row"><button id="beep">放一声</button><button id="left" disabled>左边响</button><button id="right" disabled>右边响</button></div>`
      : `<p>点一下，能清楚听到声音就行。</p><div class="row"><button id="beep">放一声</button></div>`}
      <p class="soft" id="ears" style="margin-top:12px">${checked && part.stereo ? "上次已经试过了，换了耳机可以再试一次。" : ""}</p></section>
    <section class="row"><button class="main" id="start" ${checked ? "" : "disabled"}>${done() ? `接着做（已做 ${done()} 段）` : "开始"}</button><span class="soft" id="status"></span></section>`;
  let side = 0, right = 0;
  by("beep").onclick = () => {
    if (!part.stereo) return beep(0);
    side = side || (Math.random() < 0.5 ? -1 : 1);
    beep(side);
    by("left").disabled = by("right").disabled = false;
  };
  const say = (heardSide) => {
    right = heardSide === side ? right + 1 : 0;
    side = 0;
    by("left").disabled = by("right").disabled = true;
    by("ears").textContent = !right ? "不对。要戴耳机，左右别戴反，再从头试一次。" : right < SIDES_RIGHT ? `对了，再来 ${SIDES_RIGHT - right} 次。` : "耳机没问题，可以开始了。";
    if (right >= SIDES_RIGHT) by("start").disabled = false;
  };
  if (part.stereo) {
    by("left").onclick = () => say(-1);
    by("right").onclick = () => say(1);
  }
  by("start").onclick = () => resume(0);
  if (Object.keys(records).length) status();
}

function finish() {
  const left = rated().length - done();
  main.innerHTML = `<section><h1>${left ? `还有 ${left} 段没做` : "全部做完了，辛苦了"}</h1>
    <p id="status"></p>
    <div class="row">${left ? `<button class="main" id="rest">接着做</button>` : ""}<button id="back">上一段</button><button id="backup" hidden>下载答案，发给找你的人</button></div>
    <div id="more"></div></section>`;
  if (left) by("rest").onclick = () => resume(0);
  by("back").onclick = () => go(at - 1);
  by("backup").onclick = download;
  status();
  if (!left && !test) offerMore();
}

async function offerMore() {
  const parts = await insist(() => post({ a: "list" })).then((listing) => choices(listing, session.task[0]), () => []);
  if (!parts.length || !by("more")) return;
  by("more").innerHTML = `<p style="margin-top:20px">还有时间的话，可以再做一份别的任务，隔几天再做也行：“${pkg.parts[parts[0]].title}”，大约 ${pkg.parts[parts[0]].minutes} 分钟。</p><button id="again">再做一份</button>`;
  by("again").onclick = async () => {
    if (unsent()) return (by("status").textContent = "这一份的答案还没传完，等一下再点。");
    message("正在分配任务，可能要十几秒……");
    const task = await obtain(session.tasks).catch(() => null);
    task ? start(task) : message("没分到，可能刚好被别人领走了，或者网络断了。", ["回到上一页", draw]);
  };
}

function intro() {
  main.innerHTML = `<section><h1>${part.title}</h1>${part.lead.map((p) => `<p>${p}</p>`).join("")}
    <p class="soft">用电脑的话可以按键盘：空格播放或暂停，R 从橙线前 ${BEFORE_MARK_S} 秒重听，数字键选答案。</p>
    <div class="row"><button class="main" id="next">${done() ? "接着做" : `明白了，先练习 ${pkg.tasks[session.task].practice.length} 段`}</button><button id="home">回到首页</button></div></section>`;
  const next = steps.findIndex((s) => s.clip && !answered(s.clip));
  by("next").onclick = () => go(next < 0 ? steps.length : next);
  by("home").onclick = () => go(-1);
  fetchAhead();
}

function rate({ clip, practice }) {
  const [length, line, earlier] = pkg.clips[clip], old = records[clip];
  const practices = pkg.tasks[session.task].practice.length, place = practice ? at : at - practices;
  main.innerHTML = `<section>
    <div class="where soft"><span>${practice ? `练习 ${place} / ${practices}` : `第 ${place} / ${rated().length - practices} 段`}</span><span id="status"></span></div>
    <div class="bar" id="bar"><i class="all"></i><i class="heard"></i><i class="now"></i>${earlier ? `<i class="mark earlier" style="left:${(earlier / length) * 100}%"></i>` : ""}<i class="mark" style="left:${(line / length) * 100}%"></i></div>
    <div class="where soft"><span id="time"></span><span>${earlier ? "灰线：旁边的人在问用户　" : ""}橙线：${part.mark}，${clock(line)}</span></div>
    <div class="row" style="margin-bottom:20px"><button class="main" id="play" disabled>正在加载</button><button id="again" disabled>从橙线前 ${BEFORE_MARK_S} 秒重听</button></div>
    ${part.questions.map((q) => `<h2>${q.text}</h2><div class="answers ${q.options.length === 5 ? "five" : ""}" data-question="${q.id}">${q.options
      .map(([value, text], i) => `<button disabled aria-pressed="${old?.[q.id] === value}">${q.options.length === 5 ? `${i + 1}<br>` : `${i + 1}. `}${text}</button>`).join("")}</div>`).join("")}
    <p class="soft" id="hint">${answered(clip) ? "" : "听完一遍就能选。"}</p>
    <div id="told"></div>
    <textarea id="note" placeholder="备注（可不填）：听不清、拿不准的地方" aria-label="备注"></textarea></section>
    <section class="row"><button id="back">上一段</button><button id="next" ${answered(clip) ? "" : "disabled"}>下一段</button><button id="help">看说明</button></section>`;
  explain(clip);
  heard = answered(clip) ? length : 0;
  plays = 0;
  shownAt = Date.now();
  status();
  by("note").value = old?.note || "";
  by("note").oninput = () => put(clip, { note: by("note").value });
  by("play").onclick = () => (!ready ? load(clip) : audio.paused ? audio.play() : audio.pause());
  by("again").onclick = () => {
    audio.currentTime = Math.max(0, line - BEFORE_MARK_S);
    audio.play();
  };
  by("bar").onclick = (event) => {
    const box = by("bar").getBoundingClientRect();
    if (ready) audio.currentTime = Math.min(((event.clientX - box.left) / box.width) * length, heard);
  };
  by("back").onclick = () => go(at - 1);
  by("next").onclick = () => go(at + 1);
  by("help").onclick = () => go(0);
  for (const q of part.questions) {
    main.querySelectorAll(`[data-question=${q.id}] button`).forEach((button, i) => (button.onclick = () => choose(clip, q, q.options[i][0])));
  }
  load(clip);
  fetchAhead();
}

// What was right in a practice clip and why, once it is answered.
function explain(clip) {
  const [right, why] = pkg.told[clip] || [];
  if (!right || !answered(clip)) return;
  const question = part.questions[0], name = question.options.find(([value]) => value === right)[1];
  by("told").innerHTML = `<p class="told"><b>${records[clip][question.id] === right ? "对，" : "应该选"}“${name}”。</b>${why}</p>`;
  by("next").disabled = false;
}

function choose(clip, question, value) {
  const before = records[clip], whole = answered(clip);
  put(clip, {
    [question.id]: value, plays: (before?.plays || 0) + plays, seconds: Math.round((before?.seconds || 0) + (Date.now() - shownAt) / 1000),
  });
  plays = 0;
  shownAt = Date.now();
  explain(clip);
  if (!answered(clip) || pkg.told[clip] || (whole && part.questions.length > 1)) {
    const options = part.questions.find((q) => q.id === question.id).options;
    main.querySelectorAll(`[data-question=${question.id}] button`).forEach((b, i) => b.setAttribute("aria-pressed", options[i][0] === value));
    return;
  }
  whole ? go(at + 1) : resume(at);
}

// Playing starts by itself where the browser allows it; a clip that is already here starts within the click that led to it.
function load(clip) {
  const entry = clipUrl(clip);
  const show = (url) => {
    if (steps[at]?.clip !== clip) return;
    ready = true;
    audio.src = url;
    by("play").disabled = false;
    tick();
    audio.play().catch(() => {});
  };
  ready = false;
  if (entry.url) return show(entry.url);
  audio.removeAttribute("src");
  entry.promise.then(show, () => {
    if (steps[at]?.clip !== clip) return;
    by("play").disabled = false;
    by("play").textContent = "没加载出来，点这里重试";
  });
}

function tick() {
  const clip = steps?.[at]?.clip;
  if (!clip || !ready) return;
  const [length, line] = pkg.clips[clip], now = audio.currentTime;
  if (!audio.seeking) heard = Math.max(heard, now);
  const whole = audio.ended || heard >= length - 0.3;
  if (whole) heard = length;
  main.querySelector(".bar .heard").style.width = `${Math.min(1, heard / length) * 100}%`;
  main.querySelector(".bar .now").style.width = `${Math.min(1, now / length) * 100}%`;
  by("time").textContent = `${clock(now)} / ${clock(length)}`;
  by("play").textContent = audio.paused ? "播放" : "暂停";
  by("again").disabled = heard < line;
  main.querySelectorAll(".answers button").forEach((button) => (button.disabled = !whole));
  if (whole) by("hint").textContent = "";
}

function draw() {
  if (at < 0) return welcome();
  if (at >= steps.length) return finish();
  steps[at].intro ? intro() : rate(steps[at]);
}

for (const event of ["timeupdate", "play", "pause", "ended", "seeked"]) audio.addEventListener(event, tick);
audio.addEventListener("play", () => (plays += 1));
addEventListener("visibilitychange", () => document.hidden && steps && unsent() && push());
addEventListener("beforeunload", (event) => steps && at >= steps.length && unsent() && event.preventDefault());
document.addEventListener("keydown", (event) => {
  const clip = steps?.[at]?.clip;
  if (!clip || event.repeat || event.target.tagName === "TEXTAREA" || event.metaKey || event.ctrlKey || event.altKey) return;
  const question = part.questions.find((q) => records[clip]?.[q.id] === undefined) || (part.questions.length === 1 && part.questions[0]);
  const button = event.code === "Space" ? by("play") : event.key.toLowerCase() === "r" ? by("again")
    : question && main.querySelectorAll(`[data-question=${question.id}] button`)[Number(event.key) - 1];
  if (button) {
    event.preventDefault();
    button.click();
  }
});

try {
  await loadPackage();
  session = read(sessionKey());
  session && !test ? begin() : gate();
} catch (error) {
  console.warn(error);
  message("链接不完整，或者网络没连上。刷新再试一次，还不行就找发给你链接的人。");
}

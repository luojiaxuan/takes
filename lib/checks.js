// Runs the checks a segment lists against one take. Each result is {k, ok, p}: k names the
// message, ok is true, false (the take must be redone) or null (shown, not checked), p holds
// the message parameters.
import { ANALYSIS_RATE } from "./audio.js";
import { said, similarity, tailSimilarity, wordDiff } from "./text.js";

const LEAD_S = 0.2;
const TAIL_S = 0.3;
// The closing phrase is a few words; the last eight seconds of speech hold it with room to spare.
const CLOSING_WINDOW_S = 8;
const r2 = (v) => Math.round(v * 100) / 100;

function region(x16, from, to) {
  return x16.subarray(Math.max(0, Math.floor(from * ANALYSIS_RATE)), Math.min(x16.length, Math.ceil(to * ANALYSIS_RATE)));
}

function lineResult(k, heard, check) {
  const ratio = similarity(heard, check.ref);
  if (!check.lexical) return { k: `${k}_info`, ok: null, p: { heard } };
  if (ratio < check.min) return { k: `${k}_fail`, ok: false, p: { heard, ref: check.ref, ratio: r2(ratio) } };
  if (ratio < 1) return { k: `${k}_diff`, ok: true, p: { diffs: wordDiff(heard, check.ref), ratio: r2(ratio) } };
  return { k: `${k}_ok`, ok: true, p: {} };
}

export async function runChecks(seg, take, { transcribe, statsOf }) {
  const { stats, x16 } = take;
  const out = [];
  const texts = {};
  if (stats.onset_s === null) return { results: [{ k: "speech_fail", ok: false, p: {} }], texts };
  const speech = [stats.onset_s - LEAD_S, stats.offset_s + TAIL_S];
  const longest = stats.pauses.length ? stats.pauses.reduce((a, b) => (b[1] - b[0] > a[1] - a[0] ? b : a)) : null;

  const wanted = {};
  for (const c of seg.checks) {
    if (["line", "absent", "present"].includes(c.type)) wanted.full = region(x16, ...speech);
    if (c.type === "closing") wanted.tail = region(x16, Math.max(speech[0], stats.offset_s - CLOSING_WINDOW_S), speech[1]);
    if (c.type === "probe" && longest) {
      wanted.before = region(x16, speech[0], longest[0] + 0.15);
      wanted.after = region(x16, longest[1] - 0.15, speech[1]);
    }
  }
  const names = Object.keys(wanted);
  const heard = names.length ? await transcribe(names.map((n) => wanted[n])) : [];
  names.forEach((n, i) => (texts[n] = heard[i]));

  for (const c of seg.checks) {
    if (c.type === "speech") out.push({ k: "speech_ok", ok: true, p: { from: stats.onset_s, to: stats.offset_s } });
    else if (c.type === "level") {
      const peak = stats.speech_peak_dbfs;
      out.push({ k: peak >= c.min ? "level_ok" : "level_fail", ok: peak >= c.min, p: { peak, min: c.min } });
    } else if (c.type === "clip") {
      const ok = stats.clip_frac <= c.max;
      if (!ok) out.push({ k: "clip_fail", ok, p: { pct: r2(stats.clip_frac * 100) } });
    } else if (c.type === "pauses") {
      const n = stats.pauses.length;
      out.push({ k: n >= c.min_count ? "pauses_ok" : "pauses_fail", ok: n >= c.min_count, p: { n } });
    } else if (c.type === "line") {
      out.push(lineResult("line", texts.full, c));
    } else if (c.type === "closing") {
      const ratio = tailSimilarity(texts.tail, c.phrase);
      const ok = ratio >= c.min;
      out.push({ k: ok ? "closing_ok" : "closing_fail", ok, p: { phrase: c.phrase, tail: texts.tail.slice(-30) } });
    } else if (c.type === "longer" || c.type === "shorter") {
      const other = statsOf(c.than);
      if (!other) out.push({ k: "order_info", ok: null, p: {} });
      else {
        const a = stats.speech_s, b = other.speech_s;
        const ok = c.type === "longer" ? a > b : a < b;
        out.push({ k: `${c.type}_${ok ? "ok" : "fail"}`, ok, p: { a, b } });
      }
    } else if (c.type === "absent") {
      const hit = c.words.filter((w) => said(texts.full, w));
      out.push({ k: hit.length ? "absent_fail" : "absent_ok", ok: !hit.length, p: { hit: hit.join(", "), what: c.what } });
    } else if (c.type === "present") {
      const ok = c.words.some((w) => said(texts.full, w));
      out.push({ k: ok ? "present_ok" : "present_fail", ok, p: { words: c.words.join(", ") } });
    } else if (c.type === "probe") {
      const gap = longest ? r2(longest[1] - longest[0]) : 0;
      const ok = gap >= c.min_gap;
      out.push({ k: ok ? "gap_ok" : "gap_fail", ok, p: { gap, min: c.min_gap } });
      if (ok) {
        out.push(lineResult("after", texts.after, c));
        out.push({ k: "before_info", ok: null, p: { heard: texts.before } });
      }
    } else if (c.type === "quieter") {
      const other = statsOf(c.than);
      if (other && other.speech_dbfs !== null && stats.speech_dbfs !== null) {
        out.push({ k: "quieter_info", ok: null, p: { d: r2(other.speech_dbfs - stats.speech_dbfs) } });
      }
    } else throw new Error(`unknown check ${c.type}`);
  }
  return { results: out, texts };
}

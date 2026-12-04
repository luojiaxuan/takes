// Text comparison used by the checks. normText, ratio, tokens, wordDiff, tailSimilarity and said
// follow difflib and the regular expressions of the offline self-check, so a line passes here
// exactly when it would pass there on the same transcript.

const WORD = /[\p{L}\p{N}_]/u;
const LEADING_FILLER = /^[嗯啊呃哦唔额]+/u;
const CJK = /[一-鿿]/u;

export function normText(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, "").replace(LEADING_FILLER, "");
}

export function tokens(text) {
  return text.toLowerCase().replace(/['’]/g, "").match(/[a-z0-9]+|[\p{L}\p{N}_]/gu) || [];
}

// difflib.SequenceMatcher with isjunk=None and autojunk=True, over strings or arrays of strings.
class SequenceMatcher {
  constructor(a, b) {
    this.a = a;
    this.b = b;
    const b2j = new Map();
    for (let j = 0; j < b.length; j++) {
      if (!b2j.has(b[j])) b2j.set(b[j], []);
      b2j.get(b[j]).push(j);
    }
    if (b.length >= 200) {
      const limit = Math.floor(b.length / 100) + 1;
      for (const [x, idx] of [...b2j]) if (idx.length > limit) b2j.delete(x);
    }
    this.b2j = b2j;
  }

  longestMatch(alo, ahi, blo, bhi) {
    const { a, b, b2j } = this;
    let besti = alo, bestj = blo, bestsize = 0;
    let j2len = new Map();
    for (let i = alo; i < ahi; i++) {
      const next = new Map();
      for (const j of b2j.get(a[i]) || []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) || 0) + 1;
        next.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = next;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--;
      bestj--;
      bestsize++;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) {
      bestsize++;
    }
    return [besti, bestj, bestsize];
  }

  matchingBlocks() {
    const la = this.a.length, lb = this.b.length;
    const queue = [[0, la, 0, lb]];
    const blocks = [];
    while (queue.length) {
      const [alo, ahi, blo, bhi] = queue.pop();
      const [i, j, k] = this.longestMatch(alo, ahi, blo, bhi);
      if (k) {
        blocks.push([i, j, k]);
        if (alo < i && blo < j) queue.push([alo, i, blo, j]);
        if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
      }
    }
    blocks.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const merged = [];
    let [i1, j1, k1] = [0, 0, 0];
    for (const [i2, j2, k2] of blocks) {
      if (i1 + k1 === i2 && j1 + k1 === j2) k1 += k2;
      else {
        if (k1) merged.push([i1, j1, k1]);
        [i1, j1, k1] = [i2, j2, k2];
      }
    }
    if (k1) merged.push([i1, j1, k1]);
    merged.push([la, lb, 0]);
    return merged;
  }

  ratio() {
    const total = this.a.length + this.b.length;
    if (!total) return 1;
    const matches = this.matchingBlocks().reduce((s, [, , k]) => s + k, 0);
    return (2 * matches) / total;
  }

  opcodes() {
    let i = 0, j = 0;
    const out = [];
    for (const [ai, bj, size] of this.matchingBlocks()) {
      const tag = i < ai && j < bj ? "replace" : i < ai ? "delete" : j < bj ? "insert" : "";
      if (tag) out.push([tag, i, ai, j, bj]);
      i = ai + size;
      j = bj + size;
      if (size) out.push(["equal", ai, i, bj, j]);
    }
    return out;
  }
}

export function similarity(a, b) {
  return new SequenceMatcher(normText(a), normText(b)).ratio();
}

// Places where the transcript differs from the reference line, as {said, heard} pairs.
export function wordDiff(heard, ref) {
  const a = tokens(heard), b = tokens(ref);
  const sep = CJK.test(ref) ? "" : " ";
  return new SequenceMatcher(a, b)
    .opcodes()
    .filter(([op]) => op !== "equal")
    .map(([, i1, i2, j1, j2]) => ({ said: b.slice(j1, j2).join(sep), heard: a.slice(i1, i2).join(sep) }));
}

// Best match between the phrase and the end of the transcript: the last k-1 to k+1 words for
// English, or characters for Chinese, where k is the phrase's length in the same unit.
export function tailSimilarity(text, phrase) {
  const cjk = CJK.test(phrase);
  const units = cjk ? [...normText(text)] : text.split(/\s+/).filter(Boolean);
  const k = cjk ? [...normText(phrase)].length : phrase.split(/\s+/).filter(Boolean).length;
  let best = 0;
  for (let n = Math.max(1, k - 1); n <= k + 1; n++) {
    const tail = units.slice(-n).join(cjk ? "" : " ");
    best = Math.max(best, new SequenceMatcher(normText(tail), normText(phrase)).ratio());
  }
  return best;
}

// Whole-word match for English phrases, substring match for Chinese.
export function said(text, phrase) {
  const t = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
  const p = phrase.toLowerCase();
  return /[a-z]/.test(p) ? ` ${t} `.includes(` ${p} `) : t.replace(/ /g, "").includes(p);
}

export function hasWordChar(text) {
  return WORD.test(text);
}

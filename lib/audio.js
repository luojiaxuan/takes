// Microphone capture, resampling, WAV encoding and the speech statistics the checks read.

export const ANALYSIS_RATE = 16000;
// A pause counts at 500 ms; speech timestamps follow faster-whisper's Silero settings with
// min_silence_duration_ms=500 and speech_pad_ms=0, as in the offline self-check.
export const MIN_PAUSE_S = 0.5;
const VAD_WINDOW = 512;
const VAD_THRESHOLD = 0.5;
const VAD_NEG_THRESHOLD = VAD_THRESHOLD - 0.15;
const CLIP_LEVEL = 0.999;

const TAP = `
class Tap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.buf = new Float32Array(8192);
    this.n = 0;
    this.peak = 0;
    this.frames = 0;
    this.port.onmessage = (e) => {
      if (e.data === "start") { this.on = true; this.n = 0; }
      if (e.data === "stop") {
        this.on = false;
        if (this.n) this.port.postMessage({ t: "chunk", d: this.buf.slice(0, this.n) });
        this.n = 0;
        this.port.postMessage({ t: "done" });
      }
    };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        const v = Math.abs(ch[i]);
        if (v > this.peak) this.peak = v;
        if (this.on) {
          this.buf[this.n++] = ch[i];
          if (this.n === this.buf.length) { this.port.postMessage({ t: "chunk", d: this.buf.slice() }); this.n = 0; }
        }
      }
      if (++this.frames % 8 === 0) { this.port.postMessage({ t: "meter", v: this.peak }); this.peak = 0; }
    }
    return true;
  }
}
registerProcessor("tap", Tap);
`;

export class Mic {
  static async open() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, voiceIsolation: false, channelCount: 1 },
    });
    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([TAP], { type: "text/javascript" })));
    const node = new AudioWorkletNode(ctx, "tap", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });
    const mute = ctx.createGain();
    mute.gain.value = 0;
    ctx.createMediaStreamSource(stream).connect(node).connect(mute).connect(ctx.destination);
    return new Mic(stream, ctx, node);
  }

  constructor(stream, ctx, node) {
    this.stream = stream;
    this.ctx = ctx;
    this.node = node;
    this.chunks = [];
    this.onMeter = null;
    this.onDone = null;
    node.port.onmessage = ({ data }) => {
      if (data.t === "meter" && this.onMeter) this.onMeter(data.v);
      if (data.t === "chunk") this.chunks.push(data.d);
      if (data.t === "done" && this.onDone) this.onDone();
    };
  }

  get rate() {
    return this.ctx.sampleRate;
  }

  device() {
    const track = this.stream.getAudioTracks()[0];
    return { label: track.label, settings: track.getSettings(), rate: this.ctx.sampleRate, ua: navigator.userAgent };
  }

  async start() {
    await this.ctx.resume();
    this.chunks = [];
    this.node.port.postMessage("start");
  }

  stop() {
    return new Promise((resolve) => {
      this.onDone = () => {
        this.onDone = null;
        const n = this.chunks.reduce((s, c) => s + c.length, 0);
        const out = new Float32Array(n);
        let o = 0;
        for (const c of this.chunks) {
          out.set(c, o);
          o += c.length;
        }
        this.chunks = [];
        resolve(out);
      };
      this.node.port.postMessage("stop");
    });
  }

  // Plays a clip through the speaker at a fixed speech level and resolves when it has ended.
  async play(arrayBuffer, targetRmsDb = -20) {
    const buf = await this.ctx.decodeAudioData(arrayBuffer);
    const x = buf.getChannelData(0);
    let sum = 0, n = 0;
    for (let i = 0; i < x.length; i++) {
      if (Math.abs(x[i]) > 0.01) {
        sum += x[i] * x[i];
        n++;
      }
    }
    const rmsDb = n ? 10 * Math.log10(sum / n) : targetRmsDb;
    let peak = 0;
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    const gain = Math.min(10 ** ((targetRmsDb - rmsDb) / 20), 0.95 / Math.max(peak, 1e-6));
    const src = this.ctx.createBufferSource();
    const g = this.ctx.createGain();
    g.gain.value = gain;
    src.buffer = buf;
    src.connect(g).connect(this.ctx.destination);
    await this.ctx.resume();
    return new Promise((resolve) => {
      src.onended = resolve;
      src.start();
    });
  }
}

// Windowed-sinc resampler with a precomputed phase table, the same on every browser.
export function resample(x, from, to) {
  if (from === to) return x;
  const ratio = to / from;
  const cutoff = Math.min(1, ratio) * 0.95;
  const half = Math.ceil(8 / cutoff);
  const phases = 512;
  const table = new Float32Array((phases + 1) * 2 * half);
  for (let p = 0; p <= phases; p++) {
    const frac = p / phases;
    let sum = 0;
    for (let i = 0; i < 2 * half; i++) {
      const d = frac + half - 1 - i;
      const s = d === 0 ? 1 : Math.sin(Math.PI * cutoff * d) / (Math.PI * cutoff * d);
      const w = Math.abs(d) >= half ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * d) / half);
      table[p * 2 * half + i] = s * w;
      sum += s * w;
    }
    for (let i = 0; i < 2 * half; i++) table[p * 2 * half + i] /= sum;
  }
  const n = Math.floor(x.length * ratio);
  const y = new Float32Array(n);
  for (let m = 0; m < n; m++) {
    const t = m / ratio;
    const c = Math.floor(t);
    const p = Math.round((t - c) * phases);
    const row = p * 2 * half;
    const k0 = c - half + 1;
    let acc = 0;
    for (let i = 0; i < 2 * half; i++) {
      const k = k0 + i;
      if (k >= 0 && k < x.length) acc += x[k] * table[row + i];
    }
    y[m] = acc;
  }
  return y;
}

export function wavBlob(x, rate) {
  const data = new DataView(new ArrayBuffer(44 + x.length * 2));
  const str = (o, s) => [...s].forEach((ch, i) => data.setUint8(o + i, ch.charCodeAt(0)));
  str(0, "RIFF");
  data.setUint32(4, 36 + x.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, rate, true);
  data.setUint32(28, rate * 2, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  str(36, "data");
  data.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) {
    data.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(x[i] * 32768))), true);
  }
  return new Blob([data.buffer], { type: "audio/wav" });
}

// faster-whisper's get_speech_timestamps over per-window speech probabilities, with
// min_speech_duration_ms=0, min_silence_duration_ms=500 and speech_pad_ms=0.
export function speechChunks(probs, length) {
  const minSilence = (ANALYSIS_RATE * MIN_PAUSE_S);
  const atMaxSpeech = (ANALYSIS_RATE * 98) / 1000;
  const out = [];
  let triggered = false, start = 0, tempEnd = 0, prevEnd = 0, nextStart = 0;
  for (let i = 0; i < probs.length; i++) {
    const p = probs[i];
    const at = VAD_WINDOW * i;
    if (p >= VAD_THRESHOLD && tempEnd) {
      tempEnd = 0;
      if (nextStart < prevEnd) nextStart = at;
    }
    if (p >= VAD_THRESHOLD && !triggered) {
      triggered = true;
      start = at;
      continue;
    }
    if (p < VAD_NEG_THRESHOLD && triggered) {
      if (!tempEnd) tempEnd = at;
      if (at - tempEnd > atMaxSpeech) prevEnd = tempEnd;
      if (at - tempEnd < minSilence) continue;
      if (tempEnd - start > 0) out.push([start, tempEnd]);
      triggered = false;
      prevEnd = nextStart = tempEnd = 0;
    }
  }
  if (triggered && length - start > 0) out.push([start, length]);
  return out;
}

const db = (v) => Math.round(v * 10) / 10;

// Statistics of one take: x16 is the 16 kHz analysis signal, raw the capture at its own rate.
export function takeStats(x16, raw, chunks) {
  let clipped = 0;
  for (let i = 0; i < raw.length; i++) if (Math.abs(raw[i]) >= CLIP_LEVEL) clipped++;
  const stats = {
    duration_s: Math.round((x16.length / ANALYSIS_RATE) * 100) / 100,
    clip_frac: raw.length ? clipped / raw.length : 0,
  };
  if (!chunks.length) return { ...stats, onset_s: null, offset_s: null, speech_s: 0, pauses: [], speech_dbfs: null, speech_peak_dbfs: null };
  let sum = 0, n = 0, peak = 0;
  for (const [a, b] of chunks) {
    for (let i = a; i < b && i < x16.length; i++) {
      sum += x16[i] * x16[i];
      peak = Math.max(peak, Math.abs(x16[i]));
      n++;
    }
  }
  const sec = (s) => Math.round((s / ANALYSIS_RATE) * 100) / 100;
  const onset = chunks[0][0], offset = chunks[chunks.length - 1][1];
  return {
    ...stats,
    onset_s: sec(onset),
    offset_s: sec(offset),
    speech_s: sec(offset - onset),
    pauses: chunks.slice(1).map(([a], i) => [sec(chunks[i][1]), sec(a)]).filter(([a, b]) => b - a >= MIN_PAUSE_S),
    speech_dbfs: db(10 * Math.log10(sum / Math.max(n, 1) + 1e-12)),
    speech_peak_dbfs: db(20 * Math.log10(peak + 1e-12)),
  };
}

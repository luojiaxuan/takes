// Speech detection (Silero VAD) and transcription (Whisper) in the browser.
import { AutoModel, Tensor, env, pipeline } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

env.allowLocalModels = false;

const WINDOW = 512;
const CONTEXT = 64;
let vad = null;
let asr = null;
let language = null;
let toSimplified = null;
const progress = {};

function report(p) {
  if (p.status === "progress" && p.total) {
    progress[p.file] = [p.loaded, p.total];
    let loaded = 0, total = 0;
    for (const [a, b] of Object.values(progress)) {
      loaded += a;
      total += b;
    }
    postMessage({ t: "progress", loaded, total });
  }
}

async function load({ model, lang, simplified }) {
  vad = await AutoModel.from_pretrained("onnx-community/silero-vad", {
    config: { model_type: "custom" },
    dtype: "fp32",
    progress_callback: report,
  });
  asr = await pipeline("automatic-speech-recognition", model, { dtype: "q8", device: "wasm", progress_callback: report });
  language = lang;
  if (simplified) {
    const opencc = await import("https://cdn.jsdelivr.net/npm/opencc-js@1.4.2/dist/esm/t2cn.js");
    toSimplified = opencc.Converter({ from: "t", to: "cn" });
  }
}

// One speech probability per 512-sample window; each window sees the 64 samples before it.
async function speechProbs(x) {
  const sr = new Tensor("int64", BigInt64Array.from([16000n]), []);
  let state = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
  const n = Math.ceil(x.length / WINDOW);
  const probs = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const input = new Float32Array(CONTEXT + WINDOW);
    for (let j = 0; j < CONTEXT + WINDOW; j++) {
      const s = i * WINDOW - CONTEXT + j;
      input[j] = s >= 0 && s < x.length ? x[s] : 0;
    }
    const out = await vad({ input: new Tensor("float32", input, [1, CONTEXT + WINDOW]), sr, state });
    probs[i] = out.output.data[0];
    state = out.stateN;
  }
  return probs;
}

// A loop on one word ("no, no, no, ...") would run to the model's 448-token limit; real speech
// stays well under 12 tokens a second, Chinese included.
const TOKENS_PER_S = 12;

async function transcribe(x) {
  const seconds = Math.min(x.length / 16000, 30);
  const options = { chunk_length_s: 30, stride_length_s: 5, max_new_tokens: Math.ceil(seconds * TOKENS_PER_S) + 8 };
  if (language) Object.assign(options, { language, task: "transcribe" });
  const text = ((await asr(x, options)).text || "").trim();
  return toSimplified ? toSimplified(text) : text;
}

onmessage = async ({ data }) => {
  try {
    if (data.t === "load") {
      await load(data);
      postMessage({ t: "ready" });
    } else if (data.t === "vad") {
      postMessage({ t: "result", id: data.id, value: await speechProbs(data.x) });
    } else if (data.t === "asr") {
      const texts = [];
      for (const x of data.parts) texts.push(await transcribe(x));
      postMessage({ t: "result", id: data.id, value: texts });
    }
  } catch (err) {
    postMessage({ t: "error", id: data.id, message: String(err && err.stack ? err.stack : err) });
  }
};

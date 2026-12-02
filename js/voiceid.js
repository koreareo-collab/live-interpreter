// 내 목소리 구분 (화자 확인)
// - 미리 녹음한 내 목소리로 "목소리 특징값"(512개 숫자)을 만들어 이 기기에 저장해 두고,
// - 회의 중 각 발화의 특징값과 비교해서 비슷하면(내 목소리면) 번역하지 않는다.
// 모델: 3D-Speaker ERes2Net base (20만 명 학습), 약 40MB. 처음 한 번 받아서 기기에 저장(캐시)한다.
//   실제 남성 화자 7명 비교 시험에서 기존 CAM++보다 정확 (내 말 번역 8/60 -> 1/60)
// 계산은 모두 이 기기 안에서 하며, 녹음이나 특징값은 외부로 보내지 않는다.

const ORT_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const MODEL_URL = 'https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_eres2net_base_200k_sv_zh-cn_16k-common.onnx';
const MODEL_BYTES = 39600000;
export const MODEL_ID = 'eres2net-200k-v1';
const CACHE = 'live-interpreter-voice-model-v2';
const OLD_CACHES = ['live-interpreter-voice-model-v1'];
const STORE = 'live-interpreter-voice';
export const SR = 16000;

let ort = null;
let session = null;
let loading = null;

// ---------- 모델 ----------
export function isLoaded() { return !!session; }

export function loadModel(onProgress) {
  if (session) return Promise.resolve();
  if (loading) return loading;
  loading = (async () => {
    ort = await import(ORT_BASE + 'ort.wasm.min.mjs');
    ort.env.wasm.wasmPaths = ORT_BASE;
    ort.env.wasm.numThreads = 1;
    const bytes = await fetchModel(onProgress);
    session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

async function fetchModel(onProgress) {
  for (const old of OLD_CACHES) { try { await caches.delete(old); } catch {} } // 예전 모델 파일 정리
  let cache = null;
  try { cache = await caches.open(CACHE); } catch {}
  if (cache) {
    const hit = await cache.match(MODEL_URL);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  }
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error('목소리 모델을 받지 못했습니다 (' + res.status + ')');
  const total = +res.headers.get('content-length') || MODEL_BYTES;
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onProgress?.(Math.min(1, got / total));
  }
  const bytes = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { bytes.set(p, o); o += p.length; }
  if (cache) { try { await cache.put(MODEL_URL, new Response(bytes)); } catch {} }
  return bytes;
}

// ---------- Kaldi 방식 fbank (80개 멜 대역) ----------
const FL = 400, FS = 160, NFFT = 512, NMEL = 80;
const WIN = new Float32Array(FL);
for (let i = 0; i < FL; i++) WIN[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FL - 1)), 0.85);
const MEL = buildMel();

function melScale(f) { return 1127 * Math.log(1 + f / 700); }
function buildMel() {
  const lowMel = melScale(20), highMel = melScale(SR / 2);
  const delta = (highMel - lowMel) / (NMEL + 1);
  const banks = [];
  for (let m = 0; m < NMEL; m++) {
    const l = lowMel + m * delta, c = l + delta, r = c + delta;
    const w = new Float32Array(NFFT / 2);
    let first = -1, last = -1;
    for (let k = 0; k < NFFT / 2; k++) {
      const mel = melScale((SR / NFFT) * k);
      if (mel > l && mel < r) {
        w[k] = mel <= c ? (mel - l) / (c - l) : (r - mel) / (r - c);
        if (first < 0) first = k;
        last = k;
      }
    }
    banks.push({ w, first, last });
  }
  return banks;
}

// 길이 512 실수 FFT의 파워 스펙트럼 (0..255)
const RE = new Float32Array(NFFT), IM = new Float32Array(NFFT);
const REV = new Uint16Array(NFFT);
for (let i = 0, j = 0; i < NFFT; i++) {
  REV[i] = j;
  let bit = NFFT >> 1;
  while (j & bit) { j ^= bit; bit >>= 1; }
  j |= bit;
}
function powerSpectrum(frame, out) {
  for (let i = 0; i < NFFT; i++) { RE[REV[i]] = i < FL ? frame[i] : 0; IM[REV[i]] = 0; }
  for (let size = 2; size <= NFFT; size <<= 1) {
    const half = size >> 1, step = (-2 * Math.PI) / size;
    for (let i = 0; i < NFFT; i += size) {
      for (let k = 0; k < half; k++) {
        const a = step * k, wr = Math.cos(a), wi = Math.sin(a);
        const p = i + k, q = p + half;
        const tr = wr * RE[q] - wi * IM[q], ti = wr * IM[q] + wi * RE[q];
        RE[q] = RE[p] - tr; IM[q] = IM[p] - ti;
        RE[p] += tr; IM[p] += ti;
      }
    }
  }
  for (let k = 0; k < NFFT / 2; k++) out[k] = RE[k] * RE[k] + IM[k] * IM[k];
}

export function fbank(samples) {
  const n = samples.length < FL ? 0 : 1 + Math.floor((samples.length - FL) / FS);
  const feats = new Float32Array(n * NMEL);
  const frame = new Float32Array(FL);
  const pow = new Float32Array(NFFT / 2);
  for (let t = 0; t < n; t++) {
    const off = t * FS;
    let mean = 0;
    for (let i = 0; i < FL; i++) { frame[i] = samples[off + i]; mean += frame[i]; }
    mean /= FL;
    for (let i = 0; i < FL; i++) frame[i] -= mean;
    for (let i = FL - 1; i > 0; i--) frame[i] -= 0.97 * frame[i - 1];
    frame[0] -= 0.97 * frame[0];
    for (let i = 0; i < FL; i++) frame[i] *= WIN[i];
    powerSpectrum(frame, pow);
    for (let m = 0; m < NMEL; m++) {
      const { w, first, last } = MEL[m];
      let e = 0;
      for (let k = first; k <= last; k++) e += w[k] * pow[k];
      feats[t * NMEL + m] = Math.log(Math.max(e, 1.1920929e-7));
    }
  }
  // 대역별 평균 빼기 (CMN)
  for (let m = 0; m < NMEL; m++) {
    let s = 0;
    for (let t = 0; t < n; t++) s += feats[t * NMEL + m];
    s /= n || 1;
    for (let t = 0; t < n; t++) feats[t * NMEL + m] -= s;
  }
  return { feats, frames: n };
}

// ---------- 특징값 ----------
export async function embed(samples) {
  if (!session) throw new Error('목소리 모델이 아직 준비되지 않았습니다');
  const { feats, frames } = fbank(samples);
  if (frames < 30) return null; // 0.3초 미만은 비교하지 않음
  const input = new ort.Tensor('float32', feats, [1, frames, NMEL]);
  const out = await session.run({ [session.inputNames[0]]: input });
  const v = Array.from(out[session.outputNames[0]].data);
  return normalize(v);
}

function normalize(v) {
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  return v.map((x) => x / s);
}

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// 말소리가 있는 부분만 골라냄 (조용한 구간 제외)
export function voicedOnly(samples) {
  const win = 320; // 20ms
  const energies = [];
  for (let i = 0; i + win <= samples.length; i += win) {
    let e = 0;
    for (let j = 0; j < win; j++) e += samples[i + j] * samples[i + j];
    energies.push(e / win);
  }
  if (!energies.length) return samples;
  const sorted = [...energies].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.2)];
  const thr = Math.max(floor * 4, 1e-5);
  const keep = [];
  energies.forEach((e, k) => { if (e > thr) keep.push(k); });
  const out = new Float32Array(keep.length * win);
  keep.forEach((k, n) => out.set(samples.subarray(k * win, k * win + win), n * win));
  return out;
}

// ---------- 저장된 내 목소리 ----------
// 지금 모델로 만든 등록만 사용 (모델이 바뀌면 특징값이 호환되지 않아 다시 등록해야 함)
export function getProfile() {
  const p = getRawProfile();
  return p && p.model === MODEL_ID ? p : null;
}
export function getRawProfile() {
  try { return JSON.parse(localStorage.getItem(STORE) || 'null'); } catch { return null; }
}
export function needsReEnroll() {
  const p = getRawProfile();
  return !!p && p.model !== MODEL_ID;
}
export function saveProfile(p) { try { localStorage.setItem(STORE, JSON.stringify(p)); } catch {} }
export function clearProfile() { try { localStorage.removeItem(STORE); } catch {} }

// 등록: 녹음 전체에서 3초 구간 여러 개의 특징값을 평균
export async function enroll(samples) {
  const v = voicedOnly(samples);
  if (v.length < SR * 6) throw new Error('말소리가 너무 짧습니다. 조용한 곳에서 계속 읽어 주세요.');
  const wins = [];
  for (let s = 0; s + SR * 3 <= v.length; s += SR * 1.5) wins.push(v.subarray(s, s + SR * 3));
  const embs = [];
  for (const w of wins) { const e = await embed(w); if (e) embs.push(e); }
  const avg = normalize(embs[0].map((_, i) => embs.reduce((a, e) => a + e[i], 0) / embs.length));
  // 품질 점검: 구간별 특징값이 평균과 얼마나 비슷한지
  const sims = embs.map((e) => cosine(e, avg));
  const quality = sims.reduce((a, b) => a + b, 0) / sims.length;
  const old = getProfile();
  const profile = {
    emb: avg, quality, windows: embs.length, date: new Date().toISOString().slice(0, 10), model: MODEL_ID,
    embs: embs.map((e) => e.map((x) => +x.toFixed(4))),          // 구간별 특징값 (가장 비슷한 것과 비교하는 데 사용)
    learned: old?.model === MODEL_ID ? (old.learned || []) : [], // 바로잡기 버튼으로 배운 회의 중 내 목소리
  };
  saveProfile(profile);
  return profile;
}

// 판단에 쓸 내 목소리 특징값 목록: 등록 구간들 + 회의 중 배운 것
export function meEmbeddings(p) {
  const base = p.embs && p.embs.length ? p.embs : [p.emb];
  return base.concat(p.learned || []);
}

// 바로잡기 "이건 내 목소리": 회의 조건의 내 목소리를 기억 (최근 30개)
export function addLearned(e) {
  const p = getProfile();
  if (!p) return;
  p.learned = (p.learned || []).concat([Array.from(e, (x) => +x.toFixed(4))]).slice(-30);
  saveProfile(p);
}

// 바로잡기 "이건 상대방": 잘못 배운 내 목소리를 지움
export function removeLearnedLike(e) {
  const p = getProfile();
  if (!p?.learned?.length) return;
  p.learned = p.learned.filter((m) => cosine(normalize(m), normalize(Array.from(e))) < 0.9);
  saveProfile(p);
}

// ---------- 마이크 소리를 계속 저장 (최근 30초) ----------
// 각 발화의 소리를 잘라서 비교하기 위해 쓴다.
export class VoiceTap {
  constructor(stream) {
    this.ctx = new AudioContext({ sampleRate: SR });
    this.size = SR * 30;
    this.buf = new Float32Array(this.size);
    this.total = 0; // 지금까지 받은 샘플 수
    const src = this.ctx.createMediaStreamSource(stream);
    this.node = this.ctx.createScriptProcessor(2048, 1, 1);
    this.node.onaudioprocess = (e) => {
      const x = e.inputBuffer.getChannelData(0);
      for (let i = 0; i < x.length; i++) this.buf[(this.total + i) % this.size] = x[i];
      this.total += x.length;
    };
    src.connect(this.node);
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    this.node.connect(sink);
    sink.connect(this.ctx.destination);
    this.startWall = performance.now();
  }

  // 녹음 시작 후 sec초 지점의 샘플 위치
  // (오디오 처리 시계와 녹음 시계는 거의 같다고 본다)
  slice(fromSec, toSec) {
    const a = Math.max(0, Math.floor(fromSec * SR));
    const b = Math.min(this.total, Math.floor(toSec * SR));
    if (b - a < SR * 0.3 || this.total - a > this.size) return null;
    const out = new Float32Array(b - a);
    for (let i = a; i < b; i++) out[i - a] = this.buf[i % this.size];
    return out;
  }

  // 마지막 sec초
  last(sec) {
    const n = Math.min(this.total, Math.floor(sec * SR), this.size);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = this.buf[(this.total - n + i) % this.size];
    return out;
  }

  close() {
    try { this.node.disconnect(); } catch {}
    try { this.ctx.close(); } catch {}
  }
}

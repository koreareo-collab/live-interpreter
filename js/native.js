// 안드로이드 앱 안에서 실행될 때만 쓰는 부분
// - 앱이 위, 아래 마이크를 따로 받아 0.1초마다 소리(16kHz 한 채널)와 20ms마다 방향 값(두 마이크 크기 차이 dB)을 넘겨준다.
// - 여기서 그 소리를 일반 마이크처럼 쓸 수 있는 MediaStream으로 만들고, 방향 기록을 보관한다.
// 브라우저(Chrome)에서 열면 이 기능은 꺼져 있고 기존 방식 그대로 동작한다.

export const bridge = typeof window !== 'undefined' && window.AndroidAudio ? window.AndroidAudio : null;
export const isNative = () => !!bridge;

const SR = 16000;
let ctx = null, node = null, dest = null;
let queue = [];          // 받은 소리 조각들 (Float32Array)
let qOff = 0;            // 첫 조각에서 이미 꺼낸 위치
let queued = 0;          // 대기 중인 샘플 수
let primed = false;      // 처음 0.2초 모은 뒤 재생 시작 (끊김 방지)
let received = 0;        // 지금까지 받은 샘플 수
export let info = null;  // { source, channels, model }
export let startWall = 0;

// 방향 기록: 받은 위치(샘플)와 크기 차이(dB), 소리 크기
const dirLog = [];       // { s: 샘플 위치, ild, rms }

function decode(b64) {
  const bin = atob(b64);
  const n = bin.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v >= 32768) v -= 65536;
    out[i] = v / 32768;
  }
  return out;
}

export async function startNative() {
  if (!bridge) throw new Error('앱이 아닙니다');
  stopNative();
  ctx = new AudioContext({ sampleRate: SR });
  dest = ctx.createMediaStreamDestination();
  node = ctx.createScriptProcessor(1024, 1, 1);
  node.onaudioprocess = (e) => {
    const o = e.outputBuffer.getChannelData(0);
    let i = 0;
    if (primed || queued >= SR * 0.2) {
      primed = true;
      while (i < o.length && queue.length) {
        const c = queue[0];
        const take = Math.min(o.length - i, c.length - qOff);
        o.set(c.subarray(qOff, qOff + take), i);
        i += take; qOff += take; queued -= take;
        if (qOff >= c.length) { queue.shift(); qOff = 0; }
      }
    }
    for (; i < o.length; i++) o[i] = 0; // 모자라면 무음
  };
  // ScriptProcessor는 입력이 연결돼 있어야 동작하는 기기가 있어 무음 소스를 연결
  const silent = ctx.createConstantSource();
  silent.offset.value = 0;
  silent.connect(node);
  silent.start();
  node.connect(dest);

  queue = []; qOff = 0; queued = 0; primed = false; received = 0; dirLog.length = 0;
  window.__nativeAudio = (b64, ilds, rmss) => {
    const pcm = decode(b64);
    // 방향 값은 20ms(320샘플)마다 하나
    for (let k = 0; k < ilds.length; k++) dirLog.push({ s: received + k * 320, ild: ilds[k], rms: rmss[k] });
    while (dirLog.length > 50 * 120) dirLog.shift(); // 최근 2분
    received += pcm.length;
    queue.push(pcm);
    queued += pcm.length;
    while (queued > SR * 2) { const c = queue.shift(); queued -= c.length - qOff; qOff = 0; } // 너무 밀리면 버림
  };

  let r;
  try { r = JSON.parse(bridge.start()); } catch { r = { ok: false, error: '앱 마이크 오류' }; }
  if (!r.ok) { stopNative(); throw new Error(r.error || '마이크를 열 수 없습니다'); }
  info = r;
  startWall = performance.now();
  await ctx.resume();
  return dest.stream;
}

export function stopNative() {
  try { bridge?.stop(); } catch {}
  try { node?.disconnect(); } catch {}
  try { ctx?.close(); } catch {}
  ctx = null; node = null; dest = null;
  if (typeof window !== 'undefined') window.__nativeAudio = null;
}

// 앱 마이크 시작 후 sec초 구간의 방향 (원래 값, 보정 전)
// 반환: { ild: 소리 있는 구간의 크기 차이 중간값, n: 사용한 20ms 조각 수 } 또는 null
export function directionAt(fromSec, toSec) {
  const a = Math.floor(fromSec * SR), b = Math.ceil(toSec * SR);
  const xs = dirLog.filter((d) => d.s >= a && d.s <= b);
  if (!xs.length) return null;
  // 소리가 있는 조각만 (가장 큰 소리의 1/4 이상)
  const peak = Math.max(...xs.map((d) => d.rms));
  const voiced = xs.filter((d) => d.rms >= peak * 0.25 && d.rms > 0.002).map((d) => d.ild).sort((p, q) => p - q);
  if (voiced.length < 3) return null;
  return { ild: voiced[Math.floor(voiced.length / 2)], n: voiced.length };
}

// 최근 sec초 방향 (화면 표시, 방향 맞추기용)
export function recentDirection(sec) {
  const end = received / SR;
  return directionAt(Math.max(0, end - sec), end);
}

// 앱 마이크 시작 시각 기준으로 지금 몇 초인지
export function nowSec() { return received / SR; }

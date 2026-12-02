import { Segmenter, ackKorean } from './segmenter.js';
import { PROFILES, MODELS, BASE_GLOSSARY } from './profiles.js';
import { DeepgramStream } from './stt.js';
import { Speaker } from './tts.js';
import { runDemo } from './demo.js';
import { checkDeepgram, addClaudeUsage, addDeepgramSeconds, usageSummary, daysLeft, addDays } from './health.js';
import * as voice from './voiceid.js';
import { SpeakerJudge } from './speaker.js';
import * as nat from './native.js';

const $ = (id) => document.getElementById(id);

// ---------- 설정 ----------
const DEFAULTS = {
  lang: 'en', deepgramKey: '', anthropicKey: '', model: 'claude-haiku-5-5',
  source: 'mic', micId: '', diarize: true, autoCalib: false,
  endpointingMs: 400, graceMs: 1200, maxWords: 28,
  tts: 'short', ttsRate: 1.3, speakAcks: true, showReason: false,
  extraGlossary: '', dgExpires: '', anExpires: '',
  voiceFilter: true, voiceThr: 0.5,
  dirFilter: true,     // 앱 전용: 카메라 구멍 쪽 사람만 번역
  dirMin: 3,           // 방향으로 판단할 최소 크기 차이 (dB)
  dirSigns: {},        // 녹음 방식별 방향 부호 (카메라 구멍 쪽이 +가 되도록)
};
const STORE = 'live-interpreter-v1';

function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
function saveSettings() {
  try { localStorage.setItem(STORE, JSON.stringify(S)); } catch {}
}
const S = loadSettings();
// 만료일 기록이 없는 기존 키는 오늘부터 30일로 가정 (Console에서 30일로 발급)
if (S.deepgramKey && !S.dgExpires) S.dgExpires = addDays(30);
if (S.anthropicKey && !S.anExpires) S.anExpires = addDays(30);
// v2: 자동 내 목소리 등록은 상대방을 잘못 등록하는 경우가 있어 기본 끔
if (!S.v2) { S.autoCalib = false; S.v2 = true; }
// v3: 속도 우선 (사용자 요청). 가장 빠른 Haiku + 침묵 판단 0.4초
// v4: 새 판단 방식(상대 비교)에 맞춘 기준값
if (!S.v4) { if (+S.voiceThr === 0.55) S.voiceThr = 0.5; S.v4 = true; }
if (!S.v3) { S.model = 'claude-haiku-5-5'; if (+S.endpointingMs === 600) S.endpointingMs = 400; if (+S.ttsRate === 1.15) S.ttsRate = 1.3; S.v3 = true; }
saveSettings();

// ---------- 상태 ----------
let running = false;
let stopDemo = null;
let stt = null;
let mediaStream = null;
let translator = null;
let wakeLock = null;
let interim = '';
let seq = 0;
let translatorBlocked = '';     // Claude가 크레딧/키 문제로 중지된 이유
let sttState = 'idle';
let dgSecPending = 0;
let meSpeaking = false;
let lastResultAt = 0;
let calibTimer = null;
let lastSpokenId = 0;
let finalizeSent = false;
const speakOrder = [];          // 번역 순서대로 읽기 위한 대기열
const ready = new Map();        // seq -> 읽을 문장
const readyDone = new Set();    // 이미 읽기 처리한 seq
const createdAt = new Map();
const speaker = new Speaker();

const seg = new Segmenter(PROFILES[S.lang], segOpts(), onSegment);
function segOpts() { return { graceMs: +S.graceMs, maxWords: +S.maxWords }; }

// ---------- UI 공통 ----------
function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.h);
  toast.h = setTimeout(() => t.classList.remove('show'), ms);
}

function setStatus(state, text) {
  $('dot').className = 'dot ' + state;
  const labels = {
    idle: '대기', connecting: '연결 중', reconnecting: '재연결 중',
    listening: `듣는 중 (${S.lang === 'id' ? '인도네시아어' : '영어'})`,
    stopped: '정지', failed: '연결 실패', error: '오류', demo: '데모 실행 중',
  };
  $('statusText').textContent = text || labels[state] || state;
}

function renderToggles() {
  for (const b of $('langSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.lang === S.lang);
  for (const b of $('ttsSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.tts === S.tts);
  document.body.classList.toggle('hide-reason', !S.showReason);
  speaker.enabled = S.tts !== 'off';
  speaker.rate = +S.ttsRate || 1.15;
}

function renderLive() {
  const final = seg.text();
  const el = $('live');
  if (!final && !interim) {
    el.innerHTML = meSpeaking ? '<span class="interim">(내 목소리 인식 중, 번역하지 않음)</span>' : '';
    return;
  }
  el.innerHTML = '';
  if (final) el.append(final + ' ');
  if (interim) {
    const s = document.createElement('span');
    s.className = 'interim';
    s.textContent = interim;
    el.append(s);
  }
}

function showBanner(html) {
  const b = $('banner');
  if (!html) { b.style.display = 'none'; b.innerHTML = ''; return; }
  b.innerHTML = html;
  b.style.display = 'block';
}

// ---------- 경고 알림 (크레딧 부족, 키 만료, 연결 끊김) ----------
const SERVICE = { claude: 'Claude (번역)', deepgram: 'Deepgram (음성 인식)', device: '기기' };
const ACTION = {
  credit: { claude: 'platform.claude.com 에서 크레딧을 충전해 주세요.', deepgram: 'console.deepgram.com 에서 크레딧을 충전해 주세요.' },
  auth: { claude: 'platform.claude.com 에서 새 키를 발급해 설정에 넣어 주세요.', deepgram: 'console.deepgram.com 에서 새 키를 발급해 설정에 넣어 주세요.' },
  expiring: { claude: '만료 전에 새 키를 발급해 설정에 넣어 주세요.', deepgram: '만료 전에 새 키를 발급해 설정에 넣어 주세요.' },
  network: { claude: '와이파이 또는 모바일 데이터를 확인해 주세요.', deepgram: '와이파이 또는 모바일 데이터를 확인해 주세요.' },
};
const VOICE = {
  credit: { claude: '주의. 번역 크레딧이 부족합니다.', deepgram: '주의. 음성 인식 크레딧이 부족합니다.' },
  auth: { claude: '주의. 번역 키가 만료되었습니다.', deepgram: '주의. 음성 인식 키가 만료되었습니다.' },
  network: { claude: '주의. 인터넷 연결이 끊겼습니다.', deepgram: '주의. 인터넷 연결이 끊겼습니다.' },
};
const lastAlert = new Map();

function alertUser(service, code, message, { level = 'error', voice = true } = {}) {
  const key = service + ':' + code;
  if (Date.now() - (lastAlert.get(key) || 0) < 60000) return; // 같은 경고는 1분에 한 번
  lastAlert.set(key, Date.now());

  const box = document.createElement('div');
  box.className = 'alert ' + level;
  const body = document.createElement('div');
  const title = document.createElement('b');
  title.textContent = (level === 'error' ? '확인 필요: ' : '알림: ') + SERVICE[service];
  const msg = document.createElement('div');
  msg.textContent = message;
  body.append(title, msg);
  const act = ACTION[code]?.[service];
  if (act) {
    const a = document.createElement('div');
    a.className = 'act';
    a.textContent = act;
    body.append(a);
  }
  const close = document.createElement('button');
  close.className = 'btn';
  close.textContent = '닫기';
  close.onclick = () => box.remove();
  box.append(body, close);
  $('alerts').prepend(box);

  if (voice && level === 'error') speaker.alert(VOICE[code]?.[service] || '주의. ' + message);
  try { navigator.vibrate?.([300, 150, 300]); } catch {}
}

function checkExpiry() {
  for (const [service, date, has] of [['claude', S.anExpires, S.anthropicKey], ['deepgram', S.dgExpires, S.deepgramKey]]) {
    if (!has) continue;
    const d = daysLeft(date);
    if (d === null) continue;
    if (d < 0) alertUser(service, 'auth', `키 만료일(${date})이 지났습니다.`, { voice: false });
    else if (d <= 5) alertUser(service, 'expiring', `키가 ${d === 0 ? '오늘' : d + '일 후'} 만료됩니다 (${date}).`, { level: 'warn', voice: false });
  }
}

function blockTranslator(code, message) {
  translator = null;
  translatorBlocked = message;
  alertUser('claude', code, message + '. 번역을 멈추고 영어 원문만 표시합니다.');
}

const REASONS = {
  pause: '문장 끝 + 침묵', utterance_end: '1초 침묵', grace: '추가 대기 후', max: '길어서 분할',
  turn: '내 차례', speaker: '화자 변경', demo: '데모', silence: '정적 감지',
};

function newCard(segm, id) {
  const card = document.createElement('div');
  card.className = 'card pending';
  card.dataset.seq = id;
  const time = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  card.innerHTML = `
    <div class="short"></div>
    <div class="ko">해석 중...</div>
    <div class="note" hidden></div>
    <div class="src"></div>
    <div class="meta"><span>${time}</span><span class="tag reason"></span><span class="sp"></span></div>`;
  card.querySelector('.src').textContent = segm.text;
  card.querySelector('.reason').textContent = REASONS[segm.reason] || segm.reason;
  // 바로잡기 버튼: 목소리를 "학습"시킨다 (화자 번호로 통째로 빼지 않음)
  if (S.source === 'mic' && !stopDemo && judge) {
    const btn = document.createElement('button');
    btn.className = 'mebtn';
    btn.textContent = '이건 내 목소리';
    btn.onclick = () => correctCard(id, card, btn);
    card.querySelector('.meta').append(btn);
  }
  $('cards').prepend(card);
  return card;
}

// 버튼 글자: 내 목소리로 처리된 카드는 "이건 상대방", 아니면 "이건 내 목소리"
function setCardButton(card) {
  const b = card.querySelector('.mebtn');
  if (b) b.textContent = card.classList.contains('mine') ? '이건 상대방 (번역하기)' : '이건 내 목소리';
}

// 바로잡기
async function correctCard(id, card, btn) {
  const data = cardVoice.get(id);
  if (!data?.e) { toast('이 말은 목소리 정보가 없어 학습할 수 없습니다 (너무 짧음).'); return; }
  if (!card.classList.contains('mine')) {
    // 번역됐는데 사실은 내 목소리 -> 내 목소리로 학습 (다음 회의에도 기억)
    judge.addMe(data.e);
    voice.addLearned(data.e);
    readyDone.add(id); // 아직 안 읽었으면 읽지 않음
    showMine(card, { sMe: data.res?.sMe ?? 0, sOther: data.res?.sOther, why: 'button' });
    logEvent({ id, type: 'correct_to_me', text: data.text });
    toast('내 목소리로 학습했습니다. 비슷한 목소리는 이제 번역하지 않습니다.');
  } else {
    // 내 목소리로 빠졌는데 사실은 상대방 -> 상대방으로 학습하고 지금 번역
    judge.correctToOther(data.e);
    voice.removeLearnedLike(data.e);
    card.classList.remove('mine');
    card.classList.add('pending');
    card.querySelector('.ko').textContent = '해석 중...';
    logEvent({ id, type: 'correct_to_other', text: data.text });
    toast('상대방 목소리로 학습했습니다.');
    if (translator) {
      try {
        const r = await translator.translate(data.text);
        fillCard(card, r);
      } catch (e) { card.querySelector('.ko').textContent = e.message; card.classList.remove('pending'); }
    }
  }
  setCardButton(card);
}

function fillCard(card, r) {
  card.classList.remove('pending');
  card.querySelector('.ko').textContent = r.full || r.short || '';
  const sh = card.querySelector('.short');
  sh.textContent = r.short && r.full && r.short !== r.full ? '이어폰: ' + r.short : '';
  if (r.src) card.querySelector('.src').textContent = r.src;
  const n = card.querySelector('.note');
  if (r.note) { n.textContent = r.note; n.hidden = false; }
}

// ---------- 음성 출력 순서 관리 ----------
function queueSpeech(id) { speakOrder.push(id); createdAt.set(id, Date.now()); }
function markReady(id, text) {
  if (readyDone.has(id)) return; // 요약을 먼저 읽은 경우 전체 결과로 다시 읽지 않음
  readyDone.add(id);
  // 순서 대기에서 이미 빠진(늦게 도착한) 번역: 그 뒤 것이 아직 안 읽혔으면 지금 읽는다
  if (!speakOrder.includes(id)) {
    if (text && id > lastSpokenId && Date.now() - createdAt.get(id) < 20000) { speaker.say(text); lastSpokenId = id; }
    createdAt.delete(id);
    return;
  }
  ready.set(id, text || '');
  drainSpeech();
}
function drainSpeech() {
  const now = Date.now();
  while (speakOrder.length) {
    const id = speakOrder[0];
    if (!ready.has(id)) {
      if (now - createdAt.get(id) > 12000) { speakOrder.shift(); continue; } // 너무 늦으면 순서에서 뺌 (도착하면 markReady가 처리)
      break;
    }
    speakOrder.shift();
    const text = ready.get(id);
    ready.delete(id);
    if (text && now - createdAt.get(id) < 20000) { speaker.say(text); lastSpokenId = id; }
    createdAt.delete(id);
  }
}

// ---------- 번역 작업 (미리 시작 지원) ----------
// 말이 끝나는 순간(확정 전) 인식된 글로 번역을 먼저 시작하고,
// 확정된 덩어리가 같은 글이면 그 작업을 그대로 이어받는다. 다르면 버리고 새로 번역.
const normText = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

function startJob(text, speculative) {
  const job = { text, norm: normText(text), short: null, shortAt: 0, t0: performance.now(), onShort: null, speculative, lang: undefined, onLang: null };
  job.promise = translator.translate(text, {
    remember: !speculative,
    onShort: (s) => { job.short = s; job.shortAt = performance.now(); job.onShort?.(s); },
    onLang: (l) => { job.lang = l; job.onLang?.(l); },
  });
  job.promise.catch(() => {}); // 버려진 작업의 오류는 무시
  return job;
}

let spec = null; // 미리 시작한 번역 작업

// ---------- 내 목소리 구분 ----------
let tap = null;                    // 마이크 소리 최근 30초 보관
let judge = null;                  // 내 목소리 / 상대방 판단 (speaker.js)
const cardVoice = new Map();       // 카드 번호 -> { e: 목소리 특징값, res: 판단 결과, text }

function voiceActive() {
  return !!(tap && judge && S.voiceFilter && voice.isLoaded() && stt);
}

// 이 말의 목소리 특징값
async function segmentVoice(segm) {
  const off = (stt.recStart - tap.startWall) / 1000;
  const dur = segm.start != null && segm.end != null ? segm.end - segm.start : 0;
  if (dur < 0.3) return null;
  const pcm = tap.slice(segm.start + off - 0.1, segm.end + off + 0.2);
  if (!pcm) return null;
  const e = await voice.embed(pickVoiced(pcm));
  if (!e) return null;
  return { e, pcm, dur };
}
const pickVoiced = (x) => { const v = voice.voicedOnly(x); return v.length >= voice.SR * 0.6 ? v : x; };

// 긴 말(3초 이상)을 앞, 뒤로 나눈 특징값: 두 사람이 섞였는지 확인용 (내 목소리로 보일 때만 계산)
async function halves(pcm) {
  const half = Math.floor(pcm.length / 2);
  const out = [];
  for (const p of [pcm.subarray(0, half), pcm.subarray(half)]) { const pe = await voice.embed(pickVoiced(p)); if (pe) out.push(pe); }
  return out;
}

// 판단 순서
// 1) 목소리: 내 목소리 점수와 상대방 그룹 점수를 비교 (speaker.js)
// 2) 언어 (번역 결과와 함께 도착): 한국어는 항상 내 쪽 / 인도네시아어 모드에서 영어는 목소리도 나에 가까우면 내 쪽
// 애매하면 번역 (상대방 말을 놓치지 않는 쪽)
async function checkMine(segm, id) {
  // 1) 방향 (앱에서만): 카메라 구멍 쪽 = 대화 상대, 반대쪽 = 나
  const d = segmentDirection(segm);
  // 2) 목소리 (내 목소리 등록 시)
  let res = null, v = null;
  if (voiceActive()) {
    try { v = await segmentVoice(segm); } catch { v = null; }
    if (v) {
      res = judge.judge(v.e, v.dur);
      if (res.isMe && v.dur >= 3) {
        try { res = judge.judge(v.e, v.dur, await halves(v.pcm)); } catch {}
      }
    }
  }
  const out = { ...(res || { isMe: false }), dir: d ? d.ild : null, dur: v?.dur };

  // 방향이 확실하면 방향이 우선
  if (d && Math.abs(d.ild) >= +S.dirMin) {
    if (d.ild > 0) {
      // 카메라 구멍 쪽에서 온 말: 상대방
      out.isMe = false; out.why = 'direction';
    } else {
      // 내 쪽에서 온 말: 내 말. 단, 목소리가 확실히 다른 사람이면(옆자리 동료 등) 번역
      const clearlyOther = res && res.sMe < +S.voiceThr - 0.2;
      out.isMe = !clearlyOther; out.why = clearlyOther ? 'relative' : 'direction';
    }
  }
  // 방향 부호 자동 점검: 확실한 내 목소리가 어느 쪽에서 오는지 기록
  if (d && res && Math.abs(d.ild) >= +S.dirMin && res.sMe >= +S.voiceThr + 0.1) noteOrientation(d.ild < 0);

  if (v && res) {
    judge.learnAuto(v.e, out.isMe === res.isMe ? res : { ...res, isMe: out.isMe });
    cardVoice.set(id, { e: v.e, res: out, text: segm.text });
  }
  return out;
}

// ---------- 방향 (앱 전용) ----------
function dirSign() {
  const src = nat.info?.source;
  const v = src && S.dirSigns ? S.dirSigns[src] : undefined;
  return v === 1 || v === -1 ? v : null;
}
// 마이크 방향 시험 결과 기준 기본값: UNPROCESSED는 카메라 쪽이 -, 나머지는 +
function defaultSign() { return nat.info?.source === 'UNPROCESSED' ? -1 : 1; }

function dirActive() {
  return nat.isNative() && S.dirFilter && S.source !== 'tab' && (nat.info?.channels || 0) >= 2 && running;
}

// 이 말이 어느 쪽에서 왔는지: + 카메라 구멍 쪽(상대), - 반대쪽(나)
function segmentDirection(segm) {
  if (!dirActive() || segm.start == null || segm.end == null || !stt) return null;
  // 단어 시각(녹음 시작 기준) -> 앱 마이크 기준 (재생 대기 약 0.2초 보정)
  const off = (stt.recStart - nat.startWall) / 1000 - 0.2;
  const raw = nat.directionAt(segm.start + off - 0.1, segm.end + off + 0.1);
  if (!raw) return null;
  return { ild: raw.ild * (dirSign() ?? defaultSign()), n: raw.n };
}

// 확실한 내 목소리가 계속 "카메라 구멍 쪽"에서 온다면, 방향 부호가 반대로 맞춰진 것 -> 자동으로 뒤집음
const orient = [];
function noteOrientation(mineSideOk) {
  orient.push(mineSideOk);
  if (orient.length > 8) orient.shift();
  const bad = orient.filter((x) => !x).length;
  if (orient.length >= 5 && bad >= orient.length - 1) {
    const src = nat.info?.source;
    if (!src) return;
    S.dirSigns = { ...(S.dirSigns || {}), [src]: -(dirSign() ?? defaultSign()) };
    saveSettings();
    orient.length = 0;
    alertUser('device', 'other', '내 목소리가 계속 카메라 구멍 쪽에서 들려 방향을 반대로 맞췄습니다. 폰의 카메라 구멍이 상대방을 향하는지 확인해 주세요.', { level: 'warn', voice: false });
  }
}

// 화면 표시: 지금 말하는 쪽
function updateDirInfo() {
  const el = $('dirInfo');
  if (!el) return;
  if (!dirActive()) { el.textContent = ''; return; }
  const r = nat.recentDirection(0.6);
  if (!r) { el.textContent = ''; el.className = ''; return; }
  const o = r.ild * (dirSign() ?? defaultSign());
  if (o >= +S.dirMin) { el.textContent = '지금: 상대 쪽'; el.className = 'dir-other'; }
  else if (o <= -S.dirMin) { el.textContent = '지금: 내 쪽'; el.className = 'dir-me'; }
  else { el.textContent = '지금: 애매'; el.className = ''; }
}
setInterval(updateDirInfo, 300);

// 방향 맞추기: 카메라 구멍 쪽에서 4초 말하면, 그 쪽이 +가 되도록 부호를 정함
async function runDirCalib() {
  if (!nat.isNative()) { toast('앱에서만 쓸 수 있습니다'); return; }
  const wasRunning = running;
  if (!wasRunning) {
    try { await nat.startNative(); } catch (e) { $('dirStatus').textContent = e.message; return; }
  }
  if ((nat.info?.channels || 0) < 2) { $('dirStatus').textContent = '이 기기는 마이크 2개를 따로 받지 못합니다.'; if (!wasRunning) nat.stopNative(); return; }
  for (let s = 4; s > 0; s--) {
    $('dirStatus').textContent = `카메라 구멍 쪽에서(폰에서 1m 정도) 계속 말해 주세요... ${s}초`;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const r = nat.recentDirection(4);
  const src = nat.info?.source;
  if (!wasRunning) nat.stopNative();
  if (!r || Math.abs(r.ild) < 1.5) {
    $('dirStatus').textContent = `방향이 잘 잡히지 않았습니다 (차이 ${r ? r.ild.toFixed(1) : '-'}dB). 조금 더 크게, 카메라 구멍 바로 앞쪽에서 다시 해 주세요.`;
    return;
  }
  S.dirSigns = { ...(S.dirSigns || {}), [src]: r.ild > 0 ? 1 : -1 };
  saveSettings();
  $('dirStatus').textContent = `방향 맞추기 완료 (${src}, 차이 ${Math.abs(r.ild).toFixed(1)}dB). 이제 카메라 구멍 쪽에서 오는 말만 번역합니다.`;
}

function showMine(card, m) {
  card.classList.add('mine');
  card.classList.remove('pending');
  card.querySelector('.ko').textContent = m.why === 'language' ? `(내 말: ${m.lang === 'ko' ? '한국어' : '영어'}, 번역 안 함)`
    : m.why === 'direction' ? '(내 쪽에서 온 말, 번역 안 함)' : '(내 목소리, 번역 안 함)';
  card.querySelector('.short').textContent = '';
  const n = card.querySelector('.note'); n.hidden = true;
  addTag(card, voiceTag(m));
  setCardButton(card);
}

function voiceTag(m) {
  const why = { absolute: '', relative: '', mixed: ' 섞임', button: ' 수정', language: ' 언어', direction: ' 방향' }[m.why] ?? '';
  const dir = m.dir != null ? `방향 ${m.dir > 0 ? '+' : ''}${m.dir.toFixed(1)}dB` : '';
  if (m.sMe == null) return [dir, `판단${why}`].filter(Boolean).join(' / ');
  return [`나 ${m.sMe.toFixed(2)}${m.sOther != null ? ` / 상대 ${m.sOther.toFixed(2)}` : ''}`, dir].filter(Boolean).join(' / ') + why;
}

function addTag(card, text) {
  const t = document.createElement('span');
  t.className = 'tag reason';
  t.textContent = text;
  card.querySelector('.meta .reason').after(t);
}

function maybeSpeculate(now) {
  if (!translator || !running || stopDemo) return;
  const cand = [seg.text(), interim].filter(Boolean).join(' ').trim();
  if (!cand || now - lastResultAt < 150) return;
  if (spec && spec.norm === normText(cand)) return;
  const words = cand.split(/\s+/).length;
  const complete = seg.isComplete(cand) || (PROFILES[S.lang].trustPause && !seg.isDangling(cand) && words >= 3);
  if (!complete || words < 2) return;
  spec = startJob(cand, true);
}

function takeJob(text) {
  if (spec && spec.norm === normText(text)) {
    const job = spec;
    spec = null;
    job.adopted = true;
    job.promise.then((r) => { if (!r.skip) translator.remember(r.src || text, r.full || r.short || ''); }).catch(() => {});
    return job;
  }
  return startJob(text, false);
}

// 언어로 내 말 판단
// - 한국어: 어느 모드든 내 쪽 (번역할 필요 없음)
// - 인도네시아어 모드에서 영어: 목소리도 나에 어느 정도 가까울 때만 내 쪽
//   (인도네시아 상대가 나에게 영어로 말하는 경우를 놓치지 않기 위해)
function langIsMine(lang, v) {
  if (!lang) return false;
  if (lang === 'ko') return true;
  if (S.lang === 'id' && lang === 'en') return v.sMe != null && v.sMe >= 0.3 && (v.sOther == null || v.sMe >= v.sOther);
  return false;
}

// ---------- 회의 기록 (기준값 조정용, 이 기기에만 저장) ----------
const LOG_KEY = 'live-interpreter-log';
let meetingLog = [];
function logEvent(rec) {
  meetingLog.push(rec);
  if (meetingLog.length > 500) meetingLog.shift();
}
function saveLog() {
  if (!meetingLog.length) return;
  try {
    localStorage.setItem(LOG_KEY, JSON.stringify({ saved: new Date().toISOString(), lang: S.lang, model: S.model,
      voiceThr: S.voiceThr, enrolled: !!voice.getProfile(), learned: voice.getProfile()?.learned?.length || 0, items: meetingLog }));
  } catch {}
}
function exportLog() {
  saveLog();
  let data = null;
  try { data = localStorage.getItem(LOG_KEY); } catch {}
  if (!data) { toast('저장된 회의 기록이 없습니다.'); return; }
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  if (nat.isNative()) { // 앱: 카톡, 메일 등으로 보내기
    try { nat.bridge.share(`통역기 회의 기록 ${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`, data); } catch { toast('보내기를 열 수 없습니다.'); }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  a.download = `interpreter_log_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.json`;
  document.body.append(a);
  a.click();
  a.remove();
}

// ---------- 덩어리 처리 ----------
async function onSegment(segm) {
  if (segm.kind === 'filler') return;
  const id = ++seq;
  const card = newCard(segm, id);
  queueSpeech(id);

  // 내 말인지 판단: 목소리(번역과 동시에 진행) + 언어(번역 응답 맨 앞에 도착)
  const voiceP = checkMine(segm, id);
  let resolveLang;
  const langP = new Promise((r) => { resolveLang = r; });
  const mineP = Promise.all([voiceP, langP]).then(([v, lang]) => {
    if (v.isMe) return v;
    if (langIsMine(lang, v)) return { ...v, isMe: true, why: 'language', lang };
    return v;
  });
  let mine = null;
  const segLog = { id, at: new Date().toISOString().slice(11, 19), text: segm.text.slice(0, 120), reason: segm.reason,
    dur: segm.start != null && segm.end != null ? +(segm.end - segm.start).toFixed(2) : null };
  mineP.then((m) => {
    Object.assign(segLog, { me: m.isMe, sMe: m.sMe != null ? +m.sMe.toFixed(3) : null,
      sOther: m.sOther != null ? +m.sOther.toFixed(3) : null, dir: m.dir != null ? +m.dir.toFixed(2) : null,
      why: m.why || null, lang: m.lang || null });
    logEvent(segLog);
    if (!m.isMe) { if (m.sMe != null || m.dir != null) addTag(card, voiceTag(m)); return; }
    mine = m;
    showMine(card, m);
    markReady(id, '');
  });
  // 읽기/표시는 판정이 끝난 뒤에만
  const say = (text) => mineP.then((m) => { if (!m.isMe) markReady(id, text); });

  if (segm.kind === 'ack') {
    resolveLang(null);
    const ko = ackKorean(segm.text, PROFILES[S.lang]);
    card.classList.add('ack');
    fillCard(card, { full: ko });
    say(S.speakAcks ? ko : '');
    return;
  }

  if (!translator) {
    resolveLang(null);
    const why = translatorBlocked ? `(번역 중지: ${translatorBlocked})` : '(Anthropic 키가 없어 번역하지 않음)';
    fillCard(card, { full: why, short: '' });
    markReady(id, '');
    return;
  }

  try {
    const t0 = performance.now();
    const job = takeJob(segm.text);
    if (job.lang !== undefined) resolveLang(job.lang); else job.onLang = resolveLang;
    job.promise.then((r) => resolveLang(r.lang ?? null), () => resolveLang(null));
    let shortAt = 0;
    const onShort = (s) => {
      shortAt = performance.now();
      // 요약이 완성되는 즉시 이어폰으로 (전체 번역은 화면에 이어서 채움)
      if (S.tts !== 'full') say(s);
      mineP.then((m) => {
        if (!m.isMe && card.classList.contains('pending')) {
          card.classList.remove('pending');
          card.querySelector('.ko').textContent = s;
        }
      });
    };
    if (job.short) onShort(job.short); else job.onShort = onShort;
    const r = await job.promise;
    addClaudeUsage(S.model, r.usage);
    if (job.speculative) card.dataset.early = '1';
    await mineP;
    segLog.shortSec = shortAt ? +((shortAt - t0) / 1000).toFixed(2) : null;
    if (mine) return; // 내 말: 번역 결과는 표시하지 않음
    if (r.skip) { card.remove(); markReady(id, ''); return; }
    fillCard(card, r);
    say(r.noSpeech ? '' : (S.tts === 'full' ? (r.full || r.short) : (r.short || r.full)));
    const sec = (t) => ((t - t0) / 1000).toFixed(1);
    addTag(card, `요약 ${shortAt ? Math.max(0, (shortAt - t0) / 1000).toFixed(1) : '-'}초 / 전체 ${sec(performance.now())}초${job.speculative ? ' (미리 번역)' : ''}`);
  } catch (e) {
    resolveLang(null);
    card.classList.remove('pending');
    card.classList.add('err');
    card.querySelector('.ko').textContent = e.message;
    markReady(id, '');
    if (['credit', 'auth', 'perm'].includes(e.code)) blockTranslator(e.code, e.message);
    else if (e.code === 'network') alertUser('claude', 'network', e.message, { level: 'warn', voice: false });
  }
}

// ---------- STT 이벤트 ----------
function handleResult({ words, transcript, isFinal, speechFinal }) {
  const now = Date.now();
  const others = words.filter((w) => !seg.isMe(w.speaker));
  meSpeaking = words.length > 0 && others.length === 0;
  interim = isFinal ? '' : others.map((w) => w.text).join(' ');
  if (others.length) { lastResultAt = now; finalizeSent = false; }
  seg.onResult({ words, isFinal, speechFinal }, now);
  renderLive();
}

function handleUtteranceEnd() {
  seg.onUtteranceEnd(Date.now());
  interim = '';
  renderLive();
}

setInterval(() => {
  const now = Date.now();
  // 확정 안 된 말이 남아 있는데 1.2초간 새 결과가 없으면 Deepgram에 확정 요청
  if (stt && interim && !finalizeSent && now - lastResultAt >= 1200) {
    stt.finalize();
    finalizeSent = true;
  }
  maybeSpeculate(now);
  seg.tick(now);
  drainSpeech();
  if (running) renderLive();
  if (sttState === 'listening') {
    dgSecPending += 0.1;
    if (dgSecPending >= 10) { addDeepgramSeconds(dgSecPending); dgSecPending = 0; }
  }
}, 100);

function flushUsage() {
  if (dgSecPending > 0) { addDeepgramSeconds(dgSecPending); dgSecPending = 0; }
}

async function onSttStatus(st, msg) {
  sttState = st;
  setStatus(st);
  if (st === 'reconnecting') {
    toast('음성 인식 연결이 끊겨 다시 연결 중입니다 (끊긴 동안 들은 말은 재연결 후 처리)', 3000);
  } else if (st === 'failed') {
    // 원인 확인 (크레딧 / 키 / 인터넷)
    const h = await checkDeepgram(S.deepgramKey);
    if (!h.ok) alertUser('deepgram', h.code, h.message);
    else alertUser('deepgram', 'other', msg || '음성 인식 연결이 끊겼습니다. 다시 시작해 주세요.');
    stop();
  }
}

// ---------- 시작 / 정지 ----------
function keyterms() {
  const extra = (S.extraGlossary || '').split('\n').map((l) => l.split(/[:：]/)[0].trim()).filter(Boolean);
  return [...new Set([...extra, ...BASE_GLOSSARY.map(([k]) => k)])];
}

async function makeTranslator() {
  if (!S.anthropicKey) return null;
  const { Translator } = await import('./translator.js');
  return new Translator({ apiKey: S.anthropicKey, model: S.model, profile: PROFILES[S.lang], extraGlossary: S.extraGlossary });
}

async function getAudio() {
  // 안드로이드 앱: 앱이 위, 아래 마이크를 따로 받아 넘겨줌 (방향 구분 가능)
  if (nat.isNative() && S.source !== 'tab') return nat.startNative();
  if (S.source === 'tab') {
    const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    const tracks = s.getAudioTracks();
    if (!tracks.length) {
      s.getTracks().forEach((t) => t.stop());
      throw new Error('탭 오디오가 공유되지 않았습니다. 공유 창에서 "탭 오디오 공유"를 켜 주세요.');
    }
    s.getVideoTracks().forEach((t) => t.stop());
    return new MediaStream(tracks);
  }
  const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  if (S.micId) {
    try { return await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: S.micId } } }); }
    catch { toast('선택한 마이크를 찾지 못해 자동으로 고릅니다', 3000); }
  }
  // 자동: 먼저 기본 마이크로 권한을 받은 뒤(장치 이름은 권한 후에만 보임),
  // 블루투스 이어폰 마이크가 잡혔으면 내장 마이크로 바꾼다.
  let stream = await navigator.mediaDevices.getUserMedia({ audio: base });
  const current = stream.getAudioTracks()[0]?.label || '';
  const builtIn = await pickBuiltInMic();
  if (builtIn && (BT_MIC.test(current) || !current)) {
    try {
      const better = await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: builtIn.deviceId } } });
      stream.getTracks().forEach((t) => t.stop());
      stream = better;
    } catch {}
  }
  return stream;
}

const BT_MIC = /bluetooth|headset|hands-?free|buds|airpods|\bbt\b|sco/i;

async function pickBuiltInMic() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    if (!devs.length || !devs[0].label) return null;
    return devs.find((d) => !BT_MIC.test(d.label) && d.deviceId !== 'default' && d.deviceId !== 'communications') || null;
  } catch { return null; }
}

// ---------- 지금 쓰는 마이크 이름과 소리 크기 표시 ----------
// 상대방이 말할 때 막대가 움직이면 폰 마이크가 상대방 소리를 잘 듣고 있는 것
function showMic(stream) {
  if (nat.isNative() && S.source !== 'tab') {
    const i = nat.info || {};
    $('micInfo').textContent = `앱 마이크 (${i.source || '?'}, ${i.channels || '?'}채널)` + (dirActive() ? ' / 방향 구분 켜짐' : '');
    $('micInfo').classList.remove('bad');
    if ((i.channels || 0) < 2) alertUser('device', 'other', '이 기기에서는 마이크 2개를 따로 받지 못해 방향 구분을 쓸 수 없습니다. 목소리로만 구분합니다.', { level: 'warn', voice: false });
    else if (S.dirFilter && dirSign() === null) alertUser('device', 'other', '방향 맞추기가 아직 안 되어 있어 기본값으로 동작합니다. 설정 > "방향 맞추기"를 한 번 해 주세요.', { level: 'warn', voice: false });
    return;
  }
  const label = stream.getAudioTracks()[0]?.label || '';
  const isBt = BT_MIC.test(label);
  const el = $('micInfo');
  el.textContent = S.source === 'tab' ? '입력: 회의 탭 소리' : `마이크: ${label || '기본 마이크'}`;
  el.classList.toggle('bad', isBt);
  if (isBt) {
    alertUser('device', 'other', `이어폰 마이크(${label})로 듣고 있습니다. 상대방 말이 잘 안 들어가고 내 말만 번역될 수 있습니다. 설정의 마이크에서 내장 마이크를 골라 주세요.`, { level: 'warn' });
  }
}

let meter = null;
function startMeter(stream) {
  if (meter) { clearInterval(meter.timer); try { meter.ac.close(); } catch {} meter = null; }
  try {
    const ac = new AudioContext();
    const an = ac.createAnalyser();
    an.fftSize = 512;
    ac.createMediaStreamSource(stream).connect(an);
    const data = new Uint8Array(an.fftSize);
    const timer = setInterval(() => {
      an.getByteTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
      $('levelBar').style.width = Math.min(100, (peak / 128) * 250) + '%';
    }, 100);
    meter = { ac, timer };
  } catch {}
}
function stopMeter() {
  if (meter) { clearInterval(meter.timer); try { meter.ac.close(); } catch {} meter = null; }
  $('levelBar').style.width = '0%';
  $('micInfo').textContent = '';
  $('micInfo').classList.remove('bad');
}

async function keepAwake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (running && document.visibilityState === 'visible') keepAwake();
});

function resetSession() {
  seg.reset();
  seg.setProfile(PROFILES[S.lang]);
  seg.setOptions(segOpts());
  seg.setMe(null);
  interim = '';
  speakOrder.length = 0;
  ready.clear();
  readyDone.clear();
  spec = null;
}

async function start() {
  if (!S.deepgramKey) {
    toast('설정에서 Deepgram API 키를 먼저 입력해 주세요.', 3500);
    openSettings();
    return;
  }
  resetSession();
  $('startBtn').disabled = true;
  setStatus('connecting', '키, 크레딧 확인 중');

  // 시작 전 점검: Deepgram(무료 확인) + Claude(모델 조회, 무료)
  translatorBlocked = '';
  try { translator = await makeTranslator(); }
  catch (e) { translator = null; toast('Claude 연결 모듈을 불러오지 못했습니다: ' + e.message, 4000); }
  const [dg, cl] = await Promise.all([
    checkDeepgram(S.deepgramKey),
    translator ? translator.check() : Promise.resolve({ ok: true }),
  ]);
  $('startBtn').disabled = false;
  checkExpiry();
  if (!dg.ok) {
    alertUser('deepgram', dg.code, dg.message);
    setStatus('failed', '시작할 수 없음');
    return;
  }
  if (!cl.ok) {
    if (cl.code === 'network') alertUser('claude', 'network', cl.message, { level: 'warn', voice: false });
    else blockTranslator(cl.code, cl.message);
  }

  if (S.tts !== 'off' && !speaker.hasKoreanVoice()) {
    alertUser('device', 'other', '이 기기에 한국어 음성이 없어 이어폰 안내가 안 나올 수 있습니다. 설정에서 한국어 TTS(Google 또는 Samsung)를 설치해 주세요. 화면 번역은 정상입니다.', { level: 'warn', voice: false });
  }
  speaker.say(S.lang === 'id' ? '인도네시아어 통역을 시작합니다' : '영어 통역을 시작합니다');
  try {
    mediaStream = await getAudio();
  } catch (e) {
    toast(e.message || '마이크를 사용할 수 없습니다', 4000);
    setStatus('idle');
    return;
  }

  startMeter(mediaStream);
  showMic(mediaStream);

  // 내 목소리 구분: 등록되어 있으면 소리 보관을 시작하고 모델을 준비 (준비 전까지는 모두 번역)
  cardVoice.clear();
  meetingLog = [];
  judge = null;
  const prof = voice.getProfile();
  if (S.source === 'mic' && S.voiceFilter && prof) {
    try { tap = new voice.VoiceTap(mediaStream); } catch { tap = null; }
    judge = new SpeakerJudge(voice.meEmbeddings(prof), { thr: +S.voiceThr });
    voice.loadModel()
      .then(() => { if (running) $('micInfo').textContent += ' / 내 목소리 제외 켜짐'; })
      .catch((e) => alertUser('device', 'other', '내 목소리 구분 모델을 불러오지 못해 모든 목소리를 번역합니다: ' + e.message, { level: 'warn', voice: false }));
  }

  stt = new DeepgramStream({
    apiKey: S.deepgramKey,
    profile: PROFILES[S.lang],
    keyterms: keyterms(),
    endpointingMs: +S.endpointingMs,
    utteranceEndMs: 1000,
    diarize: S.source === 'mic' && S.diarize,
    onResult: handleResult,
    onUtteranceEnd: handleUtteranceEnd,
    onStatus: onSttStatus,
    onTrackEnded: () => {
      alertUser('device', 'other', '마이크 입력이 끊겼습니다 (전화, 다른 앱 등). 다시 시작해 주세요.');
      stop();
    },
  });
  stt.start(mediaStream);
  running = true;
  keepAwake();
  $('startBtn').textContent = '정지';
  $('startBtn').classList.add('stop');
}

function stop() {
  running = false;
  seg.flush('pause');
  if (stt) { stt.onStatus = null; stt.onResult = null; stt.onUtteranceEnd = null; stt.onTrackEnded = null; stt.stop(); stt = null; }
  sttState = 'stopped';
  flushUsage();
  mediaStream?.getTracks().forEach((t) => t.stop()); mediaStream = null;
  if (nat.isNative()) nat.stopNative();
  tap?.close(); tap = null;
  saveLog();
  stopMeter();
  stopDemo?.(); stopDemo = null;
  try { wakeLock?.release(); } catch {}
  wakeLock = null;
  showBanner('');
  interim = '';
  renderLive();
  setStatus('stopped');
  $('startBtn').textContent = '시작';
  $('startBtn').classList.remove('stop');
}

async function startDemo() {
  if (running) stop();
  $('settings').close();
  resetSession();
  try { translator = await makeTranslator(); } catch { translator = null; }
  if (!translator) toast('Anthropic 키가 없으면 끊어내기만 확인됩니다', 3000);
  running = true;
  setStatus('demo');
  $('startBtn').textContent = '정지';
  $('startBtn').classList.add('stop');
  stopDemo = runDemo(S.lang, {
    endpointingMs: +S.endpointingMs,
    onResult: (r) => handleResult({ ...r, transcript: '' }),
    onUtteranceEnd: handleUtteranceEnd,
    onDone: () => { if (running) stop(); setStatus('idle', '데모 종료'); },
  });
}

// ---------- 설정 화면 ----------
const FIELDS = ['deepgramKey', 'anthropicKey', 'dgExpires', 'anExpires', 'voiceThr', 'dirMin', 'model', 'source', 'micId', 'endpointingMs', 'graceMs', 'maxWords', 'ttsRate', 'extraGlossary'];
const CHECKS = ['diarize', 'speakAcks', 'showReason', 'voiceFilter', 'dirFilter'];

async function fillMicList() {
  const sel = $('micId');
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    sel.innerHTML = '<option value="">자동 (내장 마이크 우선)</option>';
    devs.forEach((d, i) => {
      if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') return;
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `마이크 ${i + 1} (시작 후 이름 표시)`;
      sel.append(o);
    });
  } catch {}
  sel.value = S.micId;
}

function openSettings() {
  $('model').innerHTML = MODELS.map((m) => `<option value="${m.id}">${m.label}</option>`).join('');
  for (const f of FIELDS) if (f !== 'micId') $(f).value = S[f];
  for (const c of CHECKS) $(c).checked = !!S[c];
  fillMicList();
  renderUsage();
  renderVoice();
  $('settings').showModal();
}

// ---------- 내 목소리 등록 ----------
function renderVoice() {
  const p = voice.getProfile();
  $('voiceStatus').textContent = p
    ? `등록됨 (${p.date}). 녹음 품질 ${(p.quality * 100).toFixed(0)}점${p.quality < 0.6 ? ' - 낮음, 조용한 곳에서 다시 등록 권장' : ''}`
    : voice.needsReEnroll()
      ? '다시 등록 필요: 더 정확한 목소리 모델로 바뀌었습니다. "녹음해서 등록"을 한 번 더 해 주세요 (40초).'
      : '등록 안 됨. 등록하면 회의 중 내 목소리는 번역하지 않고 상대방 목소리만 번역합니다.';
  $('voiceTestBtn').disabled = !p;
  $('voiceDelBtn').disabled = !p;
}

async function recordMic(sec, onTick) {
  if (running) stop();
  const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  let stream;
  if (nat.isNative()) {
    // 앱: 회의 때와 같은 앱 마이크로 녹음 (같은 조건일수록 정확)
    stream = await nat.startNative();
    const t = new voice.VoiceTap(stream);
    try {
      for (let i = sec; i > 0; i--) { onTick?.(i); await new Promise((r) => setTimeout(r, 1000)); }
      return t.last(sec);
    } finally {
      t.close();
      nat.stopNative();
    }
  }
  if (S.micId) {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: S.micId } } }); } catch {}
  }
  if (!stream) {
    stream = await navigator.mediaDevices.getUserMedia({ audio: base });
    const builtIn = await pickBuiltInMic();
    if (builtIn && BT_MIC.test(stream.getAudioTracks()[0]?.label || '')) {
      try {
        const s2 = await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: builtIn.deviceId } } });
        stream.getTracks().forEach((t) => t.stop());
        stream = s2;
      } catch {}
    }
  }
  const t = new voice.VoiceTap(stream);
  try {
    for (let i = sec; i > 0; i--) { onTick?.(i); await new Promise((r) => setTimeout(r, 1000)); }
    return t.last(sec);
  } finally {
    t.close();
    stream.getTracks().forEach((x) => x.stop());
  }
}

const ENROLL_TEXT = [
  'Good morning. Thank you for joining the meeting today.',
  'Let me check the shipping schedule and the order status for this week.',
  'The fabric will arrive on Monday, so cutting can start on Tuesday.',
  'Please confirm the quantity and the ex-factory date by tomorrow.',
  'If the trims are late, we need to discuss a new delivery plan with the buyer.',
  'Can you send me the updated production plan and the inspection result?',
  '오늘 회의 내용은 정리해서 메일로 보내 드리겠습니다.',
  '수량과 출고일 다시 한번 확인 부탁드립니다.',
  'Baik, terima kasih. Tolong kirim jadwal produksi yang baru besok pagi.',
].join('\n');

async function runEnroll() {
  const dlg = $('enrollDlg');
  $('enrollText').textContent = ENROLL_TEXT;
  $('enrollMsg').textContent = '폰을 회의 때처럼 테이블에 두고, 평소 회의 때 목소리로 아래 문장을 읽어 주세요. 시작을 누르면 40초간 녹음합니다. 조용한 곳에서 할수록 정확합니다.';
  $('enrollGo').disabled = false;
  $('enrollGo').onclick = async () => {
    $('enrollGo').disabled = true;
    try {
      // 모델은 녹음과 동시에 받아 둠 (처음 한 번, 약 30MB)
      const modelP = voice.loadModel((p) => { $('enrollModel').textContent = `목소리 모델 받는 중 ${(p * 100).toFixed(0)}%`; });
      const pcm = await recordMic(40, (left) => { $('enrollMsg').textContent = `녹음 중... ${left}초 남음. 계속 읽어 주세요 (끝까지 읽었으면 처음부터 다시).`; });
      $('enrollMsg').textContent = '목소리 분석 중...';
      await modelP;
      $('enrollModel').textContent = '';
      const p = await voice.enroll(pcm);
      $('enrollMsg').textContent = `등록 완료. 녹음 품질 ${(p.quality * 100).toFixed(0)}점${p.quality < 0.6 ? ' (낮음: 조용한 곳에서 다시 등록하면 더 정확해집니다)' : ''}. 아래 "확인 시험"으로 바로 확인할 수 있습니다.`;
      renderVoice();
    } catch (e) {
      $('enrollMsg').textContent = '등록 실패: ' + (e.message || e);
      $('enrollGo').disabled = false;
    }
  };
  dlg.showModal();
}

async function runVoiceTest() {
  const p = voice.getProfile();
  if (!p) return;
  $('voiceStatus').textContent = '목소리 모델 준비 중...';
  try {
    await voice.loadModel((x) => { $('voiceStatus').textContent = `목소리 모델 받는 중 ${(x * 100).toFixed(0)}%`; });
    const pcm = await recordMic(4, (left) => { $('voiceStatus').textContent = `확인 시험: ${left}초 동안 아무 말이나 해 보세요`; });
    const v = voice.voicedOnly(pcm);
    const e = await voice.embed(v.length >= voice.SR * 0.8 ? v : pcm);
    if (!e) { $('voiceStatus').textContent = '말소리가 너무 짧습니다. 다시 시험해 주세요.'; return; }
    const sim = voice.cosine(e, p.emb);
    $('voiceStatus').textContent = sim >= +S.voiceThr
      ? `내 목소리로 인식했습니다 (일치 ${sim.toFixed(2)}, 기준 ${(+S.voiceThr).toFixed(2)}). 다른 사람에게 말해 보게 하면 기준보다 낮게 나와야 합니다.`
      : `내 목소리와 다르게 판단했습니다 (일치 ${sim.toFixed(2)}, 기준 ${(+S.voiceThr).toFixed(2)}). 본인이 말했는데 이렇게 나오면 다시 등록해 주세요.`;
  } catch (e) {
    $('voiceStatus').textContent = '시험 실패: ' + (e.message || e);
  }
}

$('enrollBtn').onclick = runEnroll;
$('voiceTestBtn').onclick = runVoiceTest;
$('voiceDelBtn').onclick = () => { voice.clearProfile(); renderVoice(); toast('등록한 내 목소리를 삭제했습니다.'); };
$('enrollClose').onclick = () => $('enrollDlg').close();
$('logBtn').onclick = exportLog;
$('dirCalibBtn').onclick = runDirCalib;
// 방향 구분 메뉴는 앱에서만 보임
if (nat.isNative()) {
  $('dirSection').hidden = false;
  $('appGetBox').hidden = true; // 앱 안에서는 "앱 받기" 안내 숨김
}

function renderUsage() {
  const u = usageSummary();
  $('usage').textContent =
    `${u.month} 기준, 이 기기에서 통역기가 사용한 양\n` +
    `Claude 번역: ${u.claudeCalls}회, 약 $${u.claudeUsd.toFixed(2)}\n` +
    `Deepgram 음성 인식: ${u.deepgramMin.toFixed(0)}분, 약 $${u.deepgramUsd.toFixed(2)}`;
}

$('saveSettings').onclick = () => {
  const oldDg = S.deepgramKey, oldAn = S.anthropicKey;
  const oldDgExp = S.dgExpires, oldAnExp = S.anExpires;
  for (const f of FIELDS) {
    const el = $(f);
    let v = el.value.trim ? el.value.trim() : el.value;
    if (el.type === 'number') {
      const n = Number(v);
      if (v === '' || !Number.isFinite(n)) v = DEFAULTS[f];
      else v = Math.min(Number(el.max) || Infinity, Math.max(Number(el.min) || 0, n));
    }
    S[f] = v;
  }
  // 키를 새로 넣었는데 만료일을 따로 바꾸지 않았으면 오늘부터 30일로 기록
  if (S.deepgramKey && S.deepgramKey !== oldDg && S.dgExpires === oldDgExp) S.dgExpires = addDays(30);
  if (S.anthropicKey && S.anthropicKey !== oldAn && S.anExpires === oldAnExp) S.anExpires = addDays(30);
  if (S.anthropicKey !== oldAn) translatorBlocked = '';
  for (const c of CHECKS) S[c] = $(c).checked;
  saveSettings();
  renderToggles();
  seg.setOptions(segOpts());
  $('settings').close();
  toast(running ? '저장했습니다. 일부 설정은 다시 시작해야 적용됩니다.' : '저장했습니다.');
};
$('cancelSettings').onclick = () => $('settings').close();
$('settingsBtn').onclick = openSettings;
$('demoBtn').onclick = startDemo;
$('clearBtn').onclick = () => { $('cards').innerHTML = ''; toast('기록을 지웠습니다.'); };

$('langSeg').onclick = (e) => {
  const l = e.target.dataset.lang;
  if (!l || l === S.lang) return;
  if (running) stop();
  S.lang = l;
  saveSettings();
  seg.setProfile(PROFILES[l]);
  renderToggles();
  toast(l === 'id' ? '인도네시아어 모드' : '영어 모드');
};
$('ttsSeg').onclick = (e) => {
  const t = e.target.dataset.tts;
  if (!t) return;
  S.tts = t;
  saveSettings();
  if (t === 'off') speaker.stop();
  renderToggles();
};
$('startBtn').onclick = () => (running ? stop() : start());

renderToggles();
setStatus('idle');
checkExpiry();
if (voice.needsReEnroll()) {
  alertUser('device', 'other', '목소리 구분이 더 정확한 모델로 바뀌었습니다. 설정 > 내 목소리 등록 > "녹음해서 등록"을 한 번 더 해 주세요 (와이파이에서, 40초). 다시 등록하기 전까지는 모든 목소리를 번역합니다.', { level: 'warn', voice: false });
}

// 홈 화면 앱 설치 지원
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

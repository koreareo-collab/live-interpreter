import { Segmenter, ackKorean } from './segmenter.js';
import { PROFILES, MODELS, BASE_GLOSSARY } from './profiles.js';
import { DeepgramStream } from './stt.js';
import { Speaker } from './tts.js';
import { runDemo } from './demo.js';

const $ = (id) => document.getElementById(id);

// ---------- 설정 ----------
const DEFAULTS = {
  lang: 'en', deepgramKey: '', anthropicKey: '', model: 'claude-opus-5-5',
  source: 'mic', micId: '', diarize: true, autoCalib: true,
  endpointingMs: 600, graceMs: 1200, maxWords: 28,
  tts: 'short', ttsRate: 1.15, speakAcks: true, showReason: false,
  extraGlossary: '',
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

// ---------- 상태 ----------
let running = false;
let stopDemo = null;
let stt = null;
let mediaStream = null;
let translator = null;
let wakeLock = null;
let calibrating = false;
let interim = '';
let seq = 0;
const speakOrder = [];          // 번역 순서대로 읽기 위한 대기열
const ready = new Map();        // seq -> 읽을 문장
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
    idle: '대기', connecting: '연결 중', listening: '듣는 중', reconnecting: '재연결 중',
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
  if (!final && !interim) { el.textContent = ''; return; }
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

const REASONS = {
  pause: '문장 끝 + 침묵', utterance_end: '1초 침묵', grace: '추가 대기 후', max: '길어서 분할',
  turn: '내 차례', speaker: '화자 변경', demo: '데모',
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
  if (segm.speaker !== null && segm.speaker !== undefined && S.diarize && S.source === 'mic') {
    const sp = card.querySelector('.sp');
    sp.textContent = `화자 ${segm.speaker}`;
    const btn = document.createElement('button');
    btn.className = 'mebtn';
    btn.textContent = '이건 내 목소리';
    btn.onclick = () => markMe(segm.speaker);
    card.querySelector('.meta').append(btn);
  }
  card.dataset.speaker = segm.speaker ?? '';
  $('cards').prepend(card);
  return card;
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

function markMe(spk) {
  seg.setMe(spk);
  calibrating = false;
  showBanner('');
  for (const c of document.querySelectorAll('.card')) {
    if (c.dataset.speaker === String(spk)) c.classList.add('mine');
  }
  toast(`화자 ${spk}를 내 목소리로 등록했습니다. 이후 번역하지 않습니다.`);
}

// ---------- 음성 출력 순서 관리 ----------
function queueSpeech(id) { speakOrder.push(id); createdAt.set(id, Date.now()); }
function markReady(id, text) { ready.set(id, text || ''); drainSpeech(); }
function drainSpeech() {
  const now = Date.now();
  while (speakOrder.length) {
    const id = speakOrder[0];
    if (!ready.has(id)) {
      if (now - createdAt.get(id) > 7000) { speakOrder.shift(); continue; } // 너무 늦으면 건너뜀
      break;
    }
    speakOrder.shift();
    const text = ready.get(id);
    ready.delete(id);
    if (text && now - createdAt.get(id) < 15000) speaker.say(text);
  }
}

// ---------- 덩어리 처리 ----------
async function onSegment(segm) {
  if (segm.kind === 'filler') return;
  const id = ++seq;
  const card = newCard(segm, id);
  queueSpeech(id);

  if (segm.kind === 'ack') {
    const ko = ackKorean(segm.text, PROFILES[S.lang]);
    card.classList.add('ack');
    fillCard(card, { full: ko });
    markReady(id, S.speakAcks ? ko : '');
    return;
  }

  if (!translator) {
    fillCard(card, { full: '(Anthropic 키가 없어 번역하지 않음)', short: '' });
    markReady(id, '');
    return;
  }

  try {
    const r = await translator.translate(segm.text);
    if (r.skip) { card.remove(); markReady(id, ''); return; }
    fillCard(card, r);
    markReady(id, S.tts === 'full' ? (r.full || r.short) : (r.short || r.full));
  } catch (e) {
    card.classList.remove('pending');
    card.classList.add('err');
    card.querySelector('.ko').textContent = e.message;
    markReady(id, '');
  }
}

// ---------- STT 이벤트 ----------
function handleResult({ words, transcript, isFinal, speechFinal }) {
  const now = Date.now();
  if (calibrating) {
    if (isFinal && words.length >= 3 && words[0].speaker !== null) {
      markMe(words[0].speaker);
    }
    return;
  }
  const others = words.filter((w) => !seg.isMe(w.speaker));
  interim = isFinal ? '' : others.map((w) => w.text).join(' ');
  seg.onResult({ words, isFinal, speechFinal }, now);
  renderLive();
}

function handleUtteranceEnd() {
  seg.onUtteranceEnd(Date.now());
  interim = '';
  renderLive();
}

setInterval(() => {
  seg.tick(Date.now());
  drainSpeech();
  if (running) renderLive();
}, 100);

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
  let deviceId = S.micId;
  if (!deviceId) deviceId = await pickBuiltInMic();
  return navigator.mediaDevices.getUserMedia({ audio: deviceId ? { ...base, deviceId: { exact: deviceId } } : base });
}

async function pickBuiltInMic() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    if (!devs.length || !devs[0].label) return '';
    const bt = /bluetooth|headset|hands-?free|buds|airpods|bt /i;
    const builtIn = devs.find((d) => !bt.test(d.label) && d.deviceId !== 'default' && d.deviceId !== 'communications');
    return builtIn ? builtIn.deviceId : '';
  } catch { return ''; }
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
}

async function start() {
  if (!S.deepgramKey) {
    toast('설정에서 Deepgram API 키를 먼저 입력해 주세요.', 3500);
    openSettings();
    return;
  }
  resetSession();
  speaker.say(S.lang === 'id' ? '인도네시아어 통역을 시작합니다' : '영어 통역을 시작합니다');
  try {
    mediaStream = await getAudio();
  } catch (e) {
    toast(e.message || '마이크를 사용할 수 없습니다', 4000);
    return;
  }
  try { translator = await makeTranslator(); }
  catch (e) { translator = null; toast('Claude 연결 모듈을 불러오지 못했습니다: ' + e.message, 4000); }

  calibrating = S.source === 'mic' && S.diarize && S.autoCalib;
  if (calibrating) {
    showBanner('내 목소리 등록: 아무 말이나 한 문장 말씀해 주세요. <button class="btn" id="skipCalib">건너뛰기</button>');
    $('skipCalib').onclick = () => { calibrating = false; showBanner(''); };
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
    onStatus: (st, msg) => {
      setStatus(st);
      if (st === 'failed') { toast(msg || 'Deepgram 연결 실패 (키 확인)', 5000); stop(); }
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
  stt?.stop(); stt = null;
  mediaStream?.getTracks().forEach((t) => t.stop()); mediaStream = null;
  stopDemo?.(); stopDemo = null;
  try { wakeLock?.release(); } catch {}
  wakeLock = null;
  calibrating = false;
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
const FIELDS = ['deepgramKey', 'anthropicKey', 'model', 'source', 'micId', 'endpointingMs', 'graceMs', 'maxWords', 'ttsRate', 'extraGlossary'];
const CHECKS = ['diarize', 'autoCalib', 'speakAcks', 'showReason'];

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
  $('settings').showModal();
}

$('saveSettings').onclick = () => {
  for (const f of FIELDS) S[f] = $(f).value.trim ? $(f).value.trim() : $(f).value;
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

// 크레딧, 키 상태 점검과 사용량 기록 (이 기기 기준)

// Deepgram: 빈 오디오로 요청하면 과금 없이 키/크레딧 상태만 확인된다.
//   400 = 정상 (오디오가 비어 있다는 오류) / 401 = 키 오류, 만료 / 402 = 크레딧 부족 / 403 = 권한
export async function checkDeepgram(key) {
  try {
    const r = await fetch('https://api.deepgram.com/v1/listen?model=nova-3', {
      method: 'POST',
      headers: { Authorization: 'Token ' + key, 'Content-Type': 'audio/wav' },
      body: new Uint8Array(0),
    });
    if (r.status === 400 || r.ok) return { ok: true };
    if (r.status === 401) return { ok: false, code: 'auth', message: 'Deepgram 키가 만료되었거나 올바르지 않습니다' };
    if (r.status === 402) return { ok: false, code: 'credit', message: 'Deepgram 크레딧이 부족합니다' };
    if (r.status === 403) return { ok: false, code: 'perm', message: 'Deepgram 키 권한 오류' };
    if (r.status === 429) return { ok: false, code: 'rate', message: 'Deepgram 요청 한도 초과' };
    return { ok: false, code: 'other', message: `Deepgram 상태 확인 실패 (${r.status})` };
  } catch {
    return { ok: false, code: 'network', message: '인터넷 연결을 확인해 주세요 (Deepgram)' };
  }
}

// ---------- 사용량 (월별, 이 기기에서 이 앱이 쓴 양만) ----------
// 1M 토큰당 달러 (입력, 출력). 캐시 읽기는 입력의 1/10로 계산.
const CLAUDE_PRICE = {
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
};
// Deepgram Nova-3 스트리밍 분당 요금 (추정치, 요금제에 따라 다를 수 있음)
export const DEEPGRAM_PER_MIN = 0.0077;

const UKEY = 'live-interpreter-usage';
const month = () => new Date().toISOString().slice(0, 7);

function load() {
  try {
    const u = JSON.parse(localStorage.getItem(UKEY) || '{}');
    if (u.month === month()) return u;
  } catch {}
  return { month: month(), claudeUsd: 0, claudeCalls: 0, deepgramSec: 0 };
}
function save(u) { try { localStorage.setItem(UKEY, JSON.stringify(u)); } catch {} }

export function addClaudeUsage(model, usage) {
  if (!usage) return;
  const [pi, po] = CLAUDE_PRICE[model] || CLAUDE_PRICE['claude-opus-5-5'];
  const usd = (usage.input * pi + usage.cacheWrite * pi * 1.25 + usage.cacheRead * pi * 0.1 + usage.output * po) / 1e6;
  const u = load();
  u.claudeUsd += usd;
  u.claudeCalls += 1;
  save(u);
}

export function addDeepgramSeconds(sec) {
  const u = load();
  u.deepgramSec += sec;
  save(u);
}

export function usageSummary() {
  const u = load();
  const min = u.deepgramSec / 60;
  return {
    month: u.month,
    claudeUsd: u.claudeUsd,
    claudeCalls: u.claudeCalls,
    deepgramMin: min,
    deepgramUsd: min * DEEPGRAM_PER_MIN,
  };
}

// ---------- 키 만료일 ----------
export function daysLeft(dateStr) {
  if (!dateStr) return null;
  const end = new Date(dateStr + 'T00:00:00');
  if (isNaN(end)) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((end - today) / 86400000);
}

export function addDays(n) {
  const d = new Date(Date.now() + n * 86400000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; // 현지 날짜 기준
}

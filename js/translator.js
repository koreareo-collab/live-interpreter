// Claude 해석: 부정확한 영어/인도네시아어 보정 + 짧은 한국어(이어폰) + 전체 한국어(화면)
import Anthropic from 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.9.0/+esm';
import { BASE_GLOSSARY } from './profiles.js';

// 서버 측 fallback(안전 분류기 거절 시 다른 모델로 재시도)을 지원하는 모델
const SERVER_FALLBACK = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);
// 생각 단계를 끌 수 있는 모델 (effort high 이하에서 허용)
const NO_THINKING = new Set(['claude-haiku-5-5']);

function buildSystem(profile, extraGlossary) {
  const gl = BASE_GLOSSARY.map(([k, v]) => `- ${k}: ${v}`).join('\n');
  const extra = (extraGlossary || '').trim();
  return `You are a live interpreter in a garment manufacturing business meeting.
The listener is a Korean manager at a garment factory in Indonesia. The listener understands English but wants to be sure what the other party meant.

${profile.speakerNote}

You receive one segment of the other party's speech from speech-to-text, cut at a pause. It may be a fragment, may continue the previous segment, and may contain recognition errors.

Do this:
1. Repair the segment: fix obvious speech-to-text mistakes, use the glossary and the recent context. Keep the speaker's meaning, do not add facts.
2. Translate into natural Korean business language.

Reply with JSON only, no other text:
{"skip": false, "lang": "<main language of the segment as spoken: id, en, ko, zh or other>", "short":"<Korean, very short phrase for an earphone, max ~20 characters, the key point only, keep numbers>", "full": "<Korean, complete translation of this segment>", "note": "<Korean, only if needed: uncertain numbers/dates/names, or the real intent when the wording is unclear. Otherwise empty>", "src": "<repaired source text>"}
Write the keys in exactly this order ("lang" then "short", "short" is read aloud as soon as it is complete).
For "lang", judge the language the person actually spoke. Indonesian with English garment terms mixed in is still "id". If speech-to-text produced garbled words because the person spoke a different language than expected, give that real language.

Rules:
- If the segment continues the previous one, translate only the new part, but make it read naturally.
- Keep numbers, dates, quantities, style numbers and PO numbers exactly. If a number sounds uncertain, say so in "note".
- Keep acronyms like OXF, NXF, PO, ETD as they are in Korean output.
- Use "skip": true only for pure noise or meaningless fragments (then other fields may be empty).
- Korean style: plain business tone, no emojis, do not use the characters "·", "—" or "→".

Glossary:
${gl}${extra ? '\n' + extra : ''}`;
}

export class Translator {
  constructor({ apiKey, model, profile, extraGlossary }) {
    this.client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 1, timeout: 20000 });
    this.model = model;
    this.system = buildSystem(profile, extraGlossary);
    this.history = [];
  }

  remember(src, ko) {
    this.history.push({ src, ko });
    if (this.history.length > 8) this.history.shift();
  }

  // onShort: "short"(이어폰 요약)가 완성되는 순간 호출 (스트리밍으로 전체 응답을 기다리지 않음)
  // remember: false 이면 문맥 기록에 남기지 않음 (미리 시작한 번역이 버려질 수 있을 때)
  async translate(text, { onShort, onLang, remember = true } = {}) {
    const ctx = this.history.slice(-6).map((h) => `- ${h.src}  =>  ${h.ko}`).join('\n') || '(none)';
    const params = {
      model: this.model,
      max_tokens: 2000,
      system: [{ type: 'text', text: this.system, cache_control: { type: 'ephemeral' } }],
      messages: [{
        role: 'user',
        content: `Recent context (oldest first):\n${ctx}\n\nNew segment:\n"""${text}"""`,
      }],
      output_config: { effort: 'low' },
    };
    // Haiku는 생각 단계를 끌 수 있어 가장 빠름 (Opus 5.5는 끌 수 없어 effort low만)
    if (NO_THINKING.has(this.model)) params.thinking = { type: 'disabled' };

    let res;
    let shortSent = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const stream = SERVER_FALLBACK.has(this.model)
          ? this.client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
          : this.client.messages.stream(params);
        let acc = '';
        let langSent = false;
        stream.on('text', (delta) => {
          acc += delta;
          if (!langSent && onLang) {
            const lm = acc.match(/"lang"\s*:\s*"([a-zA-Z-]+)"/);
            if (lm) { langSent = true; onLang(lm[1].toLowerCase()); }
          }
          if (shortSent || !onShort) return;
          const m = acc.match(/"short"\s*:\s*"((?:[^"\\]|\\.)*)"/);
          if (!m) return;
          shortSent = true;
          let s = m[1];
          try { s = JSON.parse('"' + m[1] + '"'); } catch {}
          if (s) onShort(s);
        });
        res = await stream.finalMessage();
        break;
      } catch (err) {
        const e = classifyError(err);
        if (e.code === 'rate' && attempt === 0 && !shortSent) { await new Promise((r) => setTimeout(r, 2000)); continue; }
        throw e;
      }
    }

    const usage = { input: res.usage?.input_tokens || 0, output: res.usage?.output_tokens || 0,
      cacheRead: res.usage?.cache_read_input_tokens || 0, cacheWrite: res.usage?.cache_creation_input_tokens || 0 };
    if (res.stop_reason === 'refusal') {
      return { skip: false, src: text, short: '', full: '(이 구간은 해석이 거절되었습니다)', note: '', usage };
    }
    const raw = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const out = parseJson(raw);
    if (!out) {
      // 형식이 깨진 경우: JSON 문자열을 읽어 주지 않도록 짧은 안내만
      const plain = raw.replace(/[{}"\[\]]/g, '').trim();
      const looksJson = /\b(short|full|src|skip)\s*:/.test(raw);
      return { skip: false, src: text, short: '', full: looksJson ? '(해석 결과 형식 오류, 원문을 참고하세요)' : plain, note: '', usage, noSpeech: true };
    }
    if (!out.skip && remember) this.remember(out.src || text, out.full || out.short || '');
    return { ...out, usage };
  }

  // 시작 전 점검: 키가 유효하고 모델을 쓸 수 있는지 (토큰 사용 없음, 무료)
  async check() {
    try {
      await this.client.models.retrieve(this.model);
      return { ok: true };
    } catch (err) {
      const e = classifyError(err);
      return { ok: false, code: e.code, message: e.message };
    }
  }
}

// 오류를 알림 종류(code)로 분류: credit(크레딧 부족) / auth(키 만료, 오류) / perm / rate / network / other
function classifyError(err) {
  const msg = String(err?.message || err);
  let code = 'other';
  let text = msg;
  if (err instanceof Anthropic.AuthenticationError) {
    code = 'auth'; text = 'Claude 키가 만료되었거나 올바르지 않습니다';
  } else if (/credit balance|billing|purchase credits/i.test(msg)) {
    code = 'credit'; text = 'Claude 크레딧이 부족합니다';
  } else if (err instanceof Anthropic.PermissionDeniedError) {
    code = 'perm'; text = 'Claude 사용 권한 오류 (모델 권한 확인)';
  } else if (err instanceof Anthropic.RateLimitError) {
    code = 'rate'; text = 'Claude 요청 한도 초과 (이 구간은 번역하지 못함)';
  } else if (err instanceof Anthropic.NotFoundError) {
    code = 'perm'; text = '선택한 Claude 모델을 찾을 수 없습니다 (설정에서 모델 변경)';
  } else if (err instanceof Anthropic.BadRequestError) {
    code = 'other'; text = 'Claude 요청 오류: ' + msg.slice(0, 160);
  } else if (err instanceof Anthropic.APIConnectionError) {
    code = 'network'; text = '인터넷 연결 오류 (Claude)';
  } else if (err instanceof Anthropic.APIError) {
    code = 'other'; text = `Claude 오류 ${err.status ?? ''}`;
  }
  return Object.assign(new Error(text), { code });
}

function parseJson(raw) {
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(raw.slice(a, b + 1)); } catch { return null; }
}

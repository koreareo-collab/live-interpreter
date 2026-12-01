// Claude 해석: 부정확한 영어/인도네시아어 보정 + 짧은 한국어(이어폰) + 전체 한국어(화면)
import Anthropic from 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.9.0/+esm';
import { BASE_GLOSSARY } from './profiles.js';

// 서버 측 fallback(안전 분류기 거절 시 다른 모델로 재시도)을 지원하는 모델
const SERVER_FALLBACK = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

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
{"skip": false, "src": "<repaired source text>", "short": "<Korean, one short sentence for an earphone, max ~30 characters, the key point only>", "full": "<Korean, complete translation of this segment>", "note": "<Korean, only if needed: uncertain numbers/dates/names, or the real intent when the wording is unclear. Otherwise empty>"}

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

  async translate(text) {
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

    let res;
    try {
      res = SERVER_FALLBACK.has(this.model)
        ? await this.client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
        : await this.client.messages.create(params);
    } catch (err) {
      throw new Error(describeError(err));
    }

    if (res.stop_reason === 'refusal') {
      return { skip: false, src: text, short: '', full: '(이 구간은 해석이 거절되었습니다)', note: '' };
    }
    const raw = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const out = parseJson(raw);
    if (!out) return { skip: false, src: text, short: '', full: raw.trim(), note: '' };
    if (!out.skip) this.remember(out.src || text, out.full || out.short || '');
    return out;
  }
}

function parseJson(raw) {
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(raw.slice(a, b + 1)); } catch { return null; }
}

function describeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Anthropic API 키가 올바르지 않습니다';
  if (err instanceof Anthropic.PermissionDeniedError) return 'Anthropic API 권한 오류 (모델 사용 권한 확인)';
  if (err instanceof Anthropic.RateLimitError) return 'Anthropic 요청 한도 초과, 잠시 후 다시 시도됩니다';
  if (err instanceof Anthropic.BadRequestError) return 'Claude 요청 오류: ' + (err.message || '').slice(0, 160);
  if (err instanceof Anthropic.APIConnectionError) return '인터넷 연결 오류 (Claude)';
  if (err instanceof Anthropic.APIError) return `Claude 오류 ${err.status ?? ''}`;
  return String(err?.message || err);
}

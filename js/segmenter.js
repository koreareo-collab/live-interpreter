// 상대방 발화를 "번역할 한 덩어리"로 끊어내는 로직.
// Deepgram 결과(확정 단어, 끊김 신호)를 받아서 아래 규칙으로 덩어리를 만든다.
//  1. 짧은 침묵(endpointing) + 문장이 끝난 형태  : 바로 내보냄 (pause)
//  2. 1초 이상 침묵(UtteranceEnd) + 문장 완결     : 바로 내보냄 (utterance_end)
//  3. 침묵이 있지만 "and / karena" 처럼 말이 덜 끝남 : graceMs 더 기다렸다가 내보냄 (grace)
//  4. 쉬지 않고 길게 말함 (maxWords / maxMs 초과)  : 쉼표, 마침표 위치에서 잘라 먼저 내보냄 (max)
//  5. 화자가 바뀜 (내 목소리 또는 다른 사람)        : 즉시 내보냄 (turn / speaker)
// 시간은 모두 호출하는 쪽이 넘겨주는 now(ms)를 사용한다 (테스트 가능하도록).

export const SEG_DEFAULTS = {
  minWords: 2,
  graceMs: 1200,
  maxWords: 28,
  maxMs: 12000,
};

const TERMINAL = /[.?!。？！]["'”’)\]]*$/;
const QUESTION = /[?？]["'”’)\]]*$/;
const BOUNDARY =/[,.;:?!，。？！]["'”’)\]]*$/;

export function normWord(w) {
  return w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}'-]+$/gu, '');
}

export class Segmenter {
  constructor(profile, opts = {}, onSegment = () => {}) {
    this.profile = profile;
    this.o = { ...SEG_DEFAULTS, ...opts };
    this.onSegment = onSegment;
    this.me = null;
    this.reset();
  }

  reset() {
    this.buf = [];
    this.times = [];   // 단어별 녹음 시각 {s, e} (목소리 비교용, 없으면 null)
    this.bufStart = 0;
    this.lastActivity = 0;
    this.pending = false;
    this.bufSpeaker = null;
  }

  setProfile(p) { this.profile = p; }
  setOptions(o) { Object.assign(this.o, o); }
  setMe(id) { this.me = id; }

  isMe(speaker) {
    return this.me !== null && speaker !== null && speaker !== undefined && speaker === this.me;
  }

  // words: [{ text, speaker }]
  onResult({ words = [], isFinal = false, speechFinal = false }, now) {
    const others = words.filter((w) => !this.isMe(w.speaker));
    if (others.length) this.lastActivity = now;
    if (!isFinal) return;

    for (const w of words) {
      if (this.isMe(w.speaker)) {
        if (this.buf.length) this.flush('turn');
        continue;
      }
      const sp = w.speaker ?? null;
      if (this.buf.length && sp !== null && this.bufSpeaker !== null && sp !== this.bufSpeaker) {
        this.flush('speaker');
      }
      if (!this.buf.length) {
        this.bufStart = now;
        this.bufSpeaker = sp;
      }
      this.buf.push(w.text);
      this.times.push({ s: w.start ?? null, e: w.end ?? null });
    }

    if (speechFinal) this.decide(now, 'pause');
    this.checkMax(now);
  }

  // 1초 이상 침묵: 마침표가 없어도(인도네시아어 실시간 인식은 마침표가 자주 빠짐)
  // "and / karena" 같은 말로 끝난 경우만 빼고 바로 내보낸다.
  onUtteranceEnd(now) {
    if (!this.buf.length) return;
    const t = this.text();
    if (this.isComplete(t) || !this.isDangling(t)) this.flush('utterance_end');
    else this.pending = true;
  }

  tick(now) {
    if (this.pending && this.buf.length && now - this.lastActivity >= this.o.graceMs) {
      this.flush('grace');
    }
    // 안전장치: 끊김 신호가 오지 않아도(완전한 무음 등) 새 말이 없으면 내보낸다
    if (this.buf.length && now - this.lastActivity >= this.o.graceMs + 600) {
      this.flush('silence');
    }
    this.checkMax(now);
  }

  text() { return this.buf.join(' ').trim(); }

  isDangling(text) {
    const words = text.split(/\s+/);
    const last = normWord(words[words.length - 1] || '');
    return this.profile.dangling.has(last);
  }

  isComplete(text) {
    if (QUESTION.test(text)) return true; // "can or not?" 처럼 질문은 바로 전달
    return TERMINAL.test(text) && !this.isDangling(text);
  }

  decide(now, reason) {
    if (!this.buf.length) return;
    const t = this.text();
    if (this.isComplete(t)) this.flush(reason);
    // 마침표가 잘 안 붙는 언어(인도네시아어): 짧은 침묵이라도 덜 끝난 말이 아니고 3단어 이상이면 바로 보냄
    else if (reason === 'pause' && this.profile.trustPause && !this.isDangling(t) && this.buf.length >= 3) this.flush(reason);
    else this.pending = true;
  }

  checkMax(now) {
    if (!this.buf.length) return;
    const tooLong = this.buf.length >= this.o.maxWords;
    const tooSlow = now - this.bufStart >= this.o.maxMs;
    if (!tooLong && !tooSlow) return;

    // 마지막 쉼표/마침표 위치에서 자른다 (너무 앞쪽이면 무시)
    let cut = -1;
    for (let i = this.buf.length - 2; i >= this.o.minWords + 2; i--) {
      if (BOUNDARY.test(this.buf[i]) && !this.profile.dangling.has(normWord(this.buf[i]))) { cut = i; break; }
    }
    if (cut >= 0) {
      const head = this.buf.slice(0, cut + 1);
      const headT = this.times.slice(0, cut + 1);
      this.buf = this.buf.slice(cut + 1);
      this.times = this.times.slice(cut + 1);
      this.emit(head, 'max', headT);
      this.bufStart = now;
    } else {
      this.flush('max');
    }
  }

  flush(reason) {
    if (!this.buf.length) return;
    const words = this.buf;
    const times = this.times;
    this.buf = [];
    this.times = [];
    this.pending = false;
    this.emit(words, reason, times);
  }

  emit(words, reason, times = []) {
    const text = words.join(' ').trim();
    if (!text) return;
    const starts = times.map((t) => t.s).filter((x) => x != null);
    const ends = times.map((t) => t.e).filter((x) => x != null);
    this.onSegment({
      text,
      reason,
      speaker: this.bufSpeaker,
      kind: classify(text, this.profile),
      complete: this.isComplete(text),
      start: starts.length ? Math.min(...starts) : null,
      end: ends.length ? Math.max(...ends) : null,
    });
  }
}

// filler: "uh, um" 만 있음  /  ack: "yes, okay, iya" 같은 짧은 대답  /  speech: 일반 발화
export function classify(text, profile) {
  const toks = text.split(/\s+/).map(normWord).filter(Boolean);
  if (!toks.length) return 'filler';
  if (toks.every((t) => profile.fillers.has(t))) return 'filler';
  if (toks.length <= 3 && toks.every((t) => profile.fillers.has(t) || profile.acks[t] !== undefined)) return 'ack';
  return 'speech';
}

export function ackKorean(text, profile) {
  const toks = text.split(/\s+/).map(normWord).filter(Boolean);
  for (const t of toks) if (profile.acks[t]) return profile.acks[t];
  return '네';
}

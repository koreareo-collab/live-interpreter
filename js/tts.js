// 한국어 음성 출력 (브라우저 내장 TTS). 블루투스 이어폰이 연결되어 있으면 이어폰으로 나온다.
// 대기열은 최대 3개. 더 밀리면 오래된 것부터 버린다.
// 안드로이드 Chrome은 onend가 안 오거나 백그라운드 뒤 멈추는 경우가 있어 감시 타이머와 resume()을 둔다.

// 안드로이드 앱 안에서는 앱의 한국어 음성(TextToSpeech)을 쓴다 (앱 화면에서는 브라우저 음성이 없거나 불안정)
const app = typeof window !== 'undefined' && window.AndroidAudio ? window.AndroidAudio : null;

export class Speaker {
  constructor() {
    this.rate = 1.15;
    this.enabled = true;
    this.queue = [];
    this.speaking = false;
    this.voice = null;
    this.watchdog = null;
    this.seq = 0;
    this.native = !!app;
    this.supported = this.native || 'speechSynthesis' in window;
    if (this.native) {
      window.__nativeTtsDone = (id) => { if (id === this.curId) this.finish(); };
    } else if (this.supported) {
      this.pickVoice();
      window.speechSynthesis.onvoiceschanged = () => this.pickVoice();
    }
  }

  finish() {
    clearTimeout(this.watchdog);
    this.speaking = false;
    this.curId = null;
    this.pump();
  }

  pickVoice() {
    const voices = window.speechSynthesis.getVoices();
    const ko = voices.filter((v) => v.lang && v.lang.toLowerCase().replace('_', '-').startsWith('ko'));
    this.voice = ko.find((v) => /google|samsung/i.test(v.name)) || ko[0] || null;
  }

  hasKoreanVoice() {
    if (!this.supported) return false;
    if (this.native) { try { return app.ttsReady(); } catch { return false; } }
    this.pickVoice();
    return !!this.voice;
  }

  say(text) {
    if (!this.supported || !this.enabled || !text) return;
    this.queue.push(text);
    while (this.queue.length > 3) this.queue.shift();
    this.pump();
  }

  pump() {
    if (this.speaking || !this.queue.length) return;
    const text = this.queue.shift();
    if (this.native) {
      this.curId = 'u' + (++this.seq);
      this.speaking = true;
      clearTimeout(this.watchdog);
      this.watchdog = setTimeout(() => this.finish(), 2000 + 130 * text.length);
      let ok = false;
      try { ok = app.speak(text, this.rate, this.curId); } catch {}
      if (!ok) this.finish();
      return;
    }
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR';
    if (this.voice) u.voice = this.voice;
    u.rate = this.rate;
    const done = () => {
      clearTimeout(this.watchdog);
      this.speaking = false;
      this.pump();
    };
    u.onend = done;
    u.onerror = done;
    this.speaking = true;
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      try { window.speechSynthesis.cancel(); } catch {}
      done();
    }, 2000 + 130 * text.length);
    try { window.speechSynthesis.resume(); } catch {}
    window.speechSynthesis.speak(u);
  }

  // 경고 안내: 음성 끔 상태여도 읽고, 대기 중인 번역보다 먼저 읽는다
  alert(text) {
    if (!this.supported || !text) return;
    this.stop();
    const was = this.enabled;
    this.enabled = true;
    this.say(text);
    this.enabled = was;
  }

  stop() {
    this.queue = [];
    clearTimeout(this.watchdog);
    if (this.native) { try { app.stopSpeak(); } catch {} }
    else if (this.supported) window.speechSynthesis.cancel();
    this.speaking = false;
    this.curId = null;
  }
}

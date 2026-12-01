// 한국어 음성 출력 (브라우저 내장 TTS). 블루투스 이어폰이 연결되어 있으면 이어폰으로 나온다.
// 밀리지 않도록 대기열은 최대 1개만 유지하고, 더 새로운 번역이 오면 대기 중인 것을 교체한다.

export class Speaker {
  constructor() {
    this.rate = 1.15;
    this.enabled = true;
    this.queue = [];
    this.speaking = false;
    this.voice = null;
    this.supported = 'speechSynthesis' in window;
    if (this.supported) {
      this.pickVoice();
      window.speechSynthesis.onvoiceschanged = () => this.pickVoice();
    }
  }

  pickVoice() {
    const voices = window.speechSynthesis.getVoices();
    const ko = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith('ko'));
    this.voice = ko.find((v) => /google/i.test(v.name)) || ko[0] || null;
  }

  say(text) {
    if (!this.supported || !this.enabled || !text) return;
    this.queue = [text]; // 대기 중인 이전 문장은 버리고 최신 것만
    this.pump();
  }

  pump() {
    if (this.speaking || !this.queue.length) return;
    const text = this.queue.shift();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR';
    if (this.voice) u.voice = this.voice;
    u.rate = this.rate;
    const done = () => { this.speaking = false; this.pump(); };
    u.onend = done;
    u.onerror = done;
    this.speaking = true;
    window.speechSynthesis.speak(u);
  }

  // 경고 안내: 음성 끔 상태여도 읽고, 대기 중인 번역보다 먼저 읽는다
  alert(text) {
    if (!this.supported || !text) return;
    window.speechSynthesis.cancel();
    this.speaking = false;
    this.queue = [];
    const was = this.enabled;
    this.enabled = true;
    this.say(text);
    this.enabled = was;
  }

  stop() {
    this.queue = [];
    if (this.supported) window.speechSynthesis.cancel();
    this.speaking = false;
  }
}

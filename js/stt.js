// Deepgram 실시간 음성 인식 (브라우저 WebSocket)
// 오디오는 MediaRecorder(webm/opus) 250ms 단위로 전송한다.

export class DeepgramStream {
  constructor({ apiKey, profile, keyterms = [], endpointingMs = 600, utteranceEndMs = 1000, diarize = true,
    onResult, onUtteranceEnd, onStatus }) {
    Object.assign(this, { apiKey, profile, keyterms, endpointingMs, utteranceEndMs, diarize,
      onResult, onUtteranceEnd, onStatus });
    this.running = false;
    this.retries = 0;
  }

  buildUrl() {
    const p = new URLSearchParams({
      model: this.profile.deepgram.model,
      language: this.profile.deepgram.language,
      punctuate: 'true',
      smart_format: 'true',
      interim_results: 'true',
      endpointing: String(this.endpointingMs),
      utterance_end_ms: String(Math.max(1000, this.utteranceEndMs)),
      vad_events: 'true',
      diarize: this.diarize ? 'true' : 'false',
    });
    // keyterm: nova-3 전용, 파라미터 반복 방식, 500 토큰 제한이라 40개까지만
    if (this.profile.deepgram.model.startsWith('nova-3')) {
      for (const k of this.keyterms.slice(0, 40)) p.append('keyterm', k);
    }
    return 'wss://api.deepgram.com/v1/listen?' + p.toString();
  }

  start(mediaStream) {
    this.stream = mediaStream;
    this.running = true;
    this.open();
  }

  open() {
    this.onStatus?.('connecting');
    const ws = new WebSocket(this.buildUrl(), ['token', this.apiKey]);
    this.ws = ws;

    ws.onopen = () => {
      this.retries = 0;
      this.onStatus?.('listening');
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
      this.rec = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
      this.rec.ondataavailable = (e) => {
        if (e.data.size > 0 && ws.readyState === WebSocket.OPEN) ws.send(e.data);
      };
      this.rec.start(250);
      this.keepAlive = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
      }, 8000);
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'Results') {
        const alt = msg.channel?.alternatives?.[0];
        if (!alt) return;
        const words = (alt.words || []).map((w) => ({
          text: w.punctuated_word || w.word,
          speaker: w.speaker ?? null,
        }));
        this.onResult?.({ words, transcript: alt.transcript || '', isFinal: !!msg.is_final, speechFinal: !!msg.speech_final });
      } else if (msg.type === 'UtteranceEnd') {
        if (msg.last_word_end !== -1) this.onUtteranceEnd?.();
      }
    };

    ws.onerror = () => this.onStatus?.('error');

    ws.onclose = (ev) => {
      clearInterval(this.keepAlive);
      try { if (this.rec && this.rec.state !== 'inactive') this.rec.stop(); } catch {}
      if (!this.running) { this.onStatus?.('stopped'); return; }
      // 1008 = 인증 실패 등 정책 위반. 키 문제는 재시도하지 않는다.
      if (ev.code === 1008 || this.retries >= 5) {
        this.running = false;
        this.onStatus?.('failed', `Deepgram 연결 종료 (code ${ev.code}${ev.reason ? ', ' + ev.reason : ''})`);
        return;
      }
      this.retries += 1;
      this.onStatus?.('reconnecting');
      setTimeout(() => this.running && this.open(), 800 * this.retries);
    };
  }

  // 들은 내용 중 아직 확정되지 않은 부분을 바로 확정해 달라고 요청 (무음이라 끊김 신호가 안 올 때)
  finalize() {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'Finalize' }));
  }

  stop() {
    this.running = false;
    clearInterval(this.keepAlive);
    try { if (this.rec && this.rec.state !== 'inactive') this.rec.stop(); } catch {}
    try {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'CloseStream' }));
        this.ws.close();
      }
    } catch {}
  }
}

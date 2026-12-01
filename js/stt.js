// Deepgram 실시간 음성 인식 (브라우저 WebSocket)
// 오디오는 MediaRecorder(webm/opus) 250ms 단위로 전송한다.
// 녹음기는 연결이 끊겨도 계속 돌리고, 끊긴 동안의 조각을 모아 두었다가 재연결 후 보낸다 (음성 유실 방지).

export class DeepgramStream {
  constructor({ apiKey, profile, keyterms = [], endpointingMs = 600, utteranceEndMs = 1000, diarize = true,
    onResult, onUtteranceEnd, onStatus, onTrackEnded }) {
    Object.assign(this, { apiKey, profile, keyterms, endpointingMs, utteranceEndMs, diarize,
      onResult, onUtteranceEnd, onStatus, onTrackEnded });
    this.running = false;
    this.retries = 0;
    this.header = null;     // 첫 조각 (WebM 헤더), 재연결 때 다시 보내야 함
    this.backlog = [];      // 연결 끊긴 동안 모아 둔 조각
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
    const track = mediaStream.getAudioTracks()[0];
    if (track) track.onended = () => { if (this.running) this.onTrackEnded?.(); };
    this.startRecorder();
    this.open();
  }

  startRecorder() {
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
    this.rec = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    this.recStart = performance.now();
    this.chunkEnds = [];   // 조각별 끝나는 시각 (녹음 시작 후 초) - 단어 시각을 녹음 시각으로 바꿀 때 사용
    this.chunkIdx = 0;
    this.rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      const idx = this.chunkIdx++;
      this.chunkEnds[idx] = (performance.now() - this.recStart) / 1000;
      if (!this.header) this.header = e.data;
      if (this.ws?.readyState === WebSocket.OPEN) {
        if (this.conn && this.conn.firstIdx === null) this.conn.firstIdx = idx;
        this.ws.send(e.data);
      } else {
        this.backlog.push({ data: e.data, idx });
        if (this.backlog.length > 100) this.backlog.shift(); // 최대 10초
      }
    };
    this.rec.start(100); // 0.1초 단위로 보내야 말 끝 판단이 빨라짐
  }

  // Deepgram 단어 시각(이 연결 기준 초) -> 녹음 시작 후 초
  toRecSec(t) {
    const c = this.conn;
    if (!c || c.firstIdx === null || t == null) return null;
    if (t < c.headerDur) return null;
    const base = c.firstIdx > 0 ? (this.chunkEnds[c.firstIdx - 1] || 0) : 0;
    return base + (t - c.headerDur);
  }

  open() {
    this.onStatus?.('connecting');
    const ws = new WebSocket(this.buildUrl(), ['token', this.apiKey]);
    this.ws = ws;

    ws.onopen = () => {
      if (!this.running || this.ws !== ws) { ws.close(); return; }
      const reconnect = this.retries > 0;
      this.retries = 0;
      this.onStatus?.('listening');
      this.conn = { firstIdx: null, headerDur: 0 };
      if (reconnect && this.header) {
        ws.send(this.header);
        this.conn.headerDur = this.chunkEnds[0] || 0;
      }
      if (this.backlog.length) this.conn.firstIdx = this.backlog[0].idx;
      for (const chunk of this.backlog) ws.send(chunk.data);
      this.backlog = [];
      this.keepAlive = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
      }, 8000);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'Results') {
        const alt = msg.channel?.alternatives?.[0];
        if (!alt) return;
        const words = (alt.words || []).map((w) => ({
          text: w.punctuated_word || w.word,
          speaker: w.speaker ?? null,
          start: this.toRecSec(w.start),
          end: this.toRecSec(w.end),
        }));
        this.onResult?.({ words, transcript: alt.transcript || '', isFinal: !!msg.is_final, speechFinal: !!msg.speech_final });
      } else if (msg.type === 'UtteranceEnd') {
        if (msg.last_word_end !== -1) this.onUtteranceEnd?.();
      }
    };

    ws.onerror = () => { if (this.ws === ws) this.onStatus?.('error'); };

    ws.onclose = (ev) => {
      clearInterval(this.keepAlive);
      if (this.ws !== ws) return;          // 이미 교체된 옛 연결
      if (!this.running) { this.onStatus?.('stopped'); return; }
      // 1008 = 인증 실패 등 정책 위반. 키 문제는 재시도하지 않는다.
      if (ev.code === 1008 || this.retries >= 5) {
        this.running = false;
        this.stopRecorder();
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

  stopRecorder() {
    try { if (this.rec && this.rec.state !== 'inactive') this.rec.stop(); } catch {}
  }

  stop() {
    this.running = false;
    clearInterval(this.keepAlive);
    this.stopRecorder();
    const ws = this.ws;
    this.ws = null;
    try {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
      ws?.close();
    } catch {}
  }
}

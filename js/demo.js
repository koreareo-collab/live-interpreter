// 데모 모드: 마이크/STT 없이 Deepgram과 같은 형태의 이벤트를 시간에 맞춰 흘려보낸다.
// 끊어내기 동작을 화면에서 확인하기 위한 용도.

const SCRIPTS = {
  en: [
    { say: 'Hi, thanks for joining.', pause: 1400 },
    { say: 'So about the PO for the fleece jacket, the fabric from the mill is late and', pause: 900 },
    { say: 'we think the NXF need to move one week, can or not?', pause: 1600 },
    { say: 'Okay.', pause: 1200 },
    { say: 'Also the lab dip for the navy color, buyer said it is too red, we already send new one yesterday, they will comment maybe Thursday, and then bulk dyeing can start next Monday if approved, so the risk is the XFTY in the shipping schedule', pause: 1500 },
    { say: 'Uh, um.', pause: 1100 },
  ],
  id: [
    { say: 'Selamat pagi Pak.', pause: 1300 },
    { say: 'Pak, kainnya dari supplier belum datang karena', pause: 900 },
    { say: 'kapalnya telat, jadi cutting mundur ke minggu depan.', pause: 1500 },
    { say: 'Iya pak.', pause: 1100 },
    { say: 'Terus untuk aksesoris, polybag sama carton udah siap, tapi label masih nunggu approval dari buyer, kalau besok udah approve kita bisa langsung jahit, jadi EXF masih aman kok', pause: 1500 },
  ],
};

export function runDemo(lang, { onResult, onUtteranceEnd, onDone, endpointingMs = 600 }) {
  const script = SCRIPTS[lang] || SCRIPTS.en;
  const timers = [];
  let t = 400;
  const at = (ms, fn) => timers.push(setTimeout(fn, ms));

  for (const line of script) {
    const words = line.say.split(' ');
    // 3단어씩 interim 후 final
    for (let i = 0; i < words.length; i += 3) {
      const chunk = words.slice(i, i + 3);
      const isLast = i + 3 >= words.length;
      const w = chunk.map((text) => ({ text, speaker: 0 }));
      at(t, () => onResult({ words: w, isFinal: false }));
      t += 3 * 230;
      at(t, () => onResult({ words: w, isFinal: true, speechFinal: isLast && line.pause >= endpointingMs }));
    }
    if (line.pause >= 1000) at(t + 1000, () => onUtteranceEnd());
    t += line.pause;
  }
  at(t + 1500, () => onDone?.());
  return () => timers.forEach(clearTimeout);
}

// 내 목소리 / 상대방 목소리 판단 (회의 한 번 동안 유지)
// 음성 인식의 "화자 번호"는 폰 한 대로 들으면 자주 틀려서(나와 상대를 같은 번호로 묶음) 쓰지 않는다.
// 대신 목소리 특징값만으로 판단한다.
//  - 내 목소리: 등록 녹음의 구간별 특징값 + 바로잡기 버튼으로 배운 것 + 회의 중 확실했던 것
//  - 상대방: 회의 중 상대로 판단된 목소리를 비슷한 것끼리 묶어 둔 그룹들
//  - 판단: 내 목소리와의 점수(sMe)를 상대방 그룹 점수(sOther)와 "비교"해서 결정
//    (점수 자체는 소음, 거리에 따라 같이 오르내리므로 비교가 절대 기준보다 안정적)

export const JUDGE_DEFAULTS = {
  thr: 0.5,        // 상대방 정보가 없을 때의 기준
  low: 0.35,       // 이보다 낮으면 내 목소리로 보지 않음
  margin: 0.12,    // 내 점수가 상대 점수보다 이만큼 높아야 내 목소리
  shortPenalty: 0.05, // 1초 미만 짧은 말은 기준을 이만큼 엄격하게
  maxMe: 40,
  maxClusters: 8,
  clusterJoin: 0.55,
};

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function normalize(v) {
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  return Array.from(v, (x) => x / s);
}

export class SpeakerJudge {
  constructor(meEmbs, opts = {}) {
    this.o = { ...JUDGE_DEFAULTS, ...opts };
    this.base = meEmbs.map(normalize);   // 등록 + 저장된 학습분 (고정)
    this.session = [];                    // 이번 회의에서 배운 내 목소리
    this.clusters = [];                   // 상대방 그룹 [{ sum, n }]
  }

  setOptions(o) { Object.assign(this.o, o); }

  // 내 목소리 점수: 가장 비슷한 3개의 평균 (여러 조건의 내 목소리를 모두 활용)
  scoreMe(e) {
    e = normalize(e);
    const all = this.base.concat(this.session);
    if (!all.length) return 0;
    const sims = all.map((m) => cosine(e, m)).sort((a, b) => b - a);
    const k = Math.min(3, sims.length);
    return sims.slice(0, k).reduce((a, b) => a + b, 0) / k;
  }

  scoreOther(e) {
    e = normalize(e);
    let best = null;
    for (const c of this.clusters) {
      const s = cosine(e, normalize(c.sum));
      if (best === null || s > best) best = s;
    }
    return best;
  }

  // parts: 긴 말을 앞, 뒤로 나눈 특징값들 (두 사람 목소리가 섞였는지 확인용, 없어도 됨)
  judge(e, dur, parts = []) {
    e = normalize(e);
    parts = parts.map(normalize);
    const o = this.o;
    const pen = dur < 1 ? o.shortPenalty : 0;
    const sMe = this.scoreMe(e);
    const sOther = this.scoreOther(e);
    let isMe;
    let why;
    // 기본은 내 목소리 점수가 기준 이상일 것.
    // 상대방 그룹 정보는 "거르는" 용도로만 쓴다: 기준을 넘었어도 아는 상대방에 더 가까우면 상대방으로.
    // (처음 등장한 상대방은 그룹이 없어서 비교가 안 되므로, 기준을 낮추는 데는 쓰지 않음)
    if (sOther === null) {
      isMe = sMe >= o.thr + pen;
      why = 'absolute';
    } else {
      const margin = sMe - sOther;
      isMe = (sMe >= o.thr - 0.03 + pen && margin >= o.margin) || sMe >= o.thr + 0.12 + pen;
      why = 'relative';
    }
    // 섞임 확인: 나눈 구간 중 하나라도 확실히 상대방이면 번역 (상대 말을 놓치지 않도록)
    if (isMe && parts.length) {
      for (const p of parts) {
        const pm = this.scoreMe(p);
        const po = this.scoreOther(p);
        if (pm < o.low || (po !== null && po > pm)) { isMe = false; why = 'mixed'; break; }
      }
    }
    return { isMe, sMe, sOther, why };
  }

  // 판단 후 학습 (확실한 경우만)
  learnAuto(e, res) {
    if (res.isMe && res.sMe >= this.o.thr && (res.sOther === null || res.sMe - res.sOther >= this.o.margin + 0.05)) {
      this.addMe(e);
    } else if (!res.isMe && res.sMe < this.o.thr - 0.05) {
      this.addOther(e);
    }
  }

  addMe(e) {
    this.session.push(normalize(e));
    if (this.session.length > this.o.maxMe) this.session.shift();
  }

  addOther(e) {
    const v = normalize(e);
    let best = -1, bi = -1;
    this.clusters.forEach((c, i) => { const s = cosine(v, normalize(c.sum)); if (s > best) { best = s; bi = i; } });
    if (bi >= 0 && best >= this.o.clusterJoin) {
      const c = this.clusters[bi];
      for (let i = 0; i < v.length; i++) c.sum[i] += v[i];
      c.n += 1;
    } else if (this.clusters.length < this.o.maxClusters) {
      this.clusters.push({ sum: Float32Array.from(v), n: 1 });
    } else {
      // 가장 적게 쓰인 그룹을 교체
      let mi = 0;
      this.clusters.forEach((c, i) => { if (c.n < this.clusters[mi].n) mi = i; });
      this.clusters[mi] = { sum: Float32Array.from(v), n: 1 };
    }
  }

  // 바로잡기: "이건 상대방" -> 이번 회의에서 배운 내 목소리 중 이것과 거의 같은 것은 지움
  correctToOther(e) {
    const v = normalize(e);
    this.session = this.session.filter((m) => cosine(m, v) < 0.9);
    this.addOther(v);
  }
}

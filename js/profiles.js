// 언어별 설정: STT 언어, 끊어내기 단어 목록, 짧은 대답, Claude 지시사항

export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (정확도 우선)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (중간)' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (속도, 비용 우선)' },
];

// 업무 용어 (STT 인식 보정 + Claude 해석에 사용)
export const BASE_GLOSSARY = [
  ['OXF', 'Original X-Factory, PO에 명시된 최초 출고일 (변경 불가)'],
  ['NXF', 'Negotiated X-Factory, 협의 후 확정된 출고 약속일'],
  ['EXF', 'Ex-Factory, 실제 공장 출고일'],
  ['XFTY', 'Shipping Schedule의 계획 출고일'],
  ['FPP', 'Factory Planning Productivity'],
  ['OTP', 'On Time Performance'],
  ['POC', 'PO Confirmation'],
  ['RM', 'Raw Material (원단, 부자재)'],
  ['PO', 'Purchase Order'],
  ['ETD', '출항 예정일'],
  ['ETA', '도착 예정일'],
  ['FOB', 'Free On Board'],
  ['CM', 'Cut and Make (임가공)'],
  ['PP sample', 'Pre-Production sample'],
  ['TOP sample', 'Top Of Production sample'],
  ['size set', '사이즈 셋 샘플'],
  ['lab dip', '랩딥 (원단 색상 승인)'],
  ['strike off', '프린트 시착'],
  ['trims', '부자재'],
  ['polybag', '폴리백'],
  ['carton', '카톤 박스'],
  ['inline inspection', '중간 검사'],
  ['final inspection', '최종 검사'],
  ['AQL', '샘플링 검사 기준'],
];
// 회사명, 바이어, 거래처 이름은 공개 파일에 넣지 않고 앱 설정의 "추가 용어"에 입력한다 (기기에만 저장).

export const PROFILES = {
  en: {
    code: 'en',
    label: 'English',
    flag: 'EN',
    deepgram: { model: 'nova-3', language: 'en' },
    dangling: new Set([
      'and', 'but', 'or', 'so', 'because', 'cause', 'the', 'a', 'an', 'to', 'of', 'for', 'with',
      'in', 'on', 'at', 'by', 'from', 'if', 'that', 'which', 'who', 'is', 'are', 'was', 'were',
      'will', 'would', 'can', 'could', 'should', 'must', 'my', 'your', 'our', 'their', 'his', 'her',
      'we', 'i', "i'm", 'you', 'they', 'it', 'like', 'about', 'than', 'then', 'also', 'maybe',
      'um', 'uh', 'very', 'more', 'need', 'want', 'have', 'has', 'had', 'be', 'not', "don't",
    ]),
    fillers: new Set(['uh', 'um', 'hmm', 'mm', 'mhm', 'er', 'ah', 'oh', 'eh']),
    acks: {
      yes: '네', yeah: '네', yep: '네', yup: '네', ok: '알겠다고 함', okay: '알겠다고 함',
      'uh-huh': '네', right: '맞다고 함', sure: '좋다고 함', alright: '알겠다고 함',
      correct: '맞다고 함', exactly: '맞다고 함', no: '아니라고 함', nope: '아니라고 함',
      got: '알겠다고 함', it: '', thanks: '고맙다고 함', thank: '고맙다고 함', you: '',
    },
    speakerNote:
      'The other party speaks English. They are usually American buyers or Chinese-American staff. ' +
      'Chinese-American speakers may drop articles or tense, use "can or not", "already" at the end, ' +
      'or translate Chinese word order directly. Speech-to-text may mishear names, numbers and acronyms.',
  },

  id: {
    code: 'id',
    label: 'Bahasa Indonesia',
    flag: 'ID',
    deepgram: { model: 'nova-3', language: 'id' },
    trustPause: true, // 실시간 인식에서 마침표가 자주 빠지므로 짧은 침묵만으로도 문장 끝으로 본다
    dangling: new Set([
      'dan', 'tapi', 'tetapi', 'atau', 'jadi', 'karena', 'karna', 'soalnya', 'yang', 'untuk', 'buat',
      'dengan', 'sama', 'di', 'ke', 'dari', 'kalau', 'kalo', 'kita', 'saya', 'aku', 'kami', 'akan',
      'mau', 'sudah', 'udah', 'belum', 'lagi', 'masih', 'terus', 'trus', 'nanti', 'supaya', 'agar',
      'bahwa', 'pada', 'oleh', 'para', 'si', 'eh', 'em', 'apa', 'harus', 'bisa', 'tidak', 'nggak', 'gak',
    ]),
    fillers: new Set(['eh', 'em', 'emm', 'hmm', 'mm', 'ehm', 'anu', 'ah', 'oh']),
    acks: {
      ya: '네', iya: '네', iyaa: '네', yaa: '네', oke: '알겠다고 함', ok: '알겠다고 함', okay: '알겠다고 함',
      siap: '알겠다고 함', sip: '좋다고 함', betul: '맞다고 함', benar: '맞다고 함', bener: '맞다고 함',
      baik: '알겠다고 함', boleh: '된다고 함', tidak: '아니라고 함', nggak: '아니라고 함', gak: '아니라고 함',
      enggak: '아니라고 함', makasih: '고맙다고 함', terima: '', kasih: '고맙다고 함', pak: '', bu: '',
    },
    speakerNote:
      'The other party speaks Indonesian, often informal Jakarta/Javanese style with garment English mixed in ' +
      '(e.g. "kain" fabric, "benang" thread, "jahit" sewing, "potong" cutting, "telat" late, "mundur" pushed back, ' +
      '"maju" pulled in, "kirim" ship/send, "lusin" dozen, "pcs", "QC", "packing"). Common informal forms: ' +
      'gak/nggak = no, udah = already, belum = not yet, besok = tomorrow, lusa = day after tomorrow, minggu depan = next week, ' +
      'dong/sih/kok/deh are tone particles. Numbers may be in ribu/juta. Speech-to-text may mishear names and acronyms.',
  },
};

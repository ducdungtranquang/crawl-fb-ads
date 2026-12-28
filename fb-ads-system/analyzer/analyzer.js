const { MongoClient } = require('mongodb');
const { Client } = require('@elastic/elasticsearch');
const { resolvePresetAnchor, computeDatasetAnchorMs } = require('./preset-anchor');

process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'TimeoutNegativeWarning') return;
  console.warn(warning.stack);
});

const originalSetTimeout = global.setTimeout;
global.setTimeout = function (callback, delay, ...args) {
  if (typeof delay === 'number' && delay < 0) {
    return originalSetTimeout(callback, 1000, ...args);
  }
  return originalSetTimeout(callback, delay, ...args);
};

process.env.TZ = 'UTC';

// ===== CONFIG =====
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/?directConnection=true&serverSelectionTimeoutMS=2000&appName=mongosh+2';
const CRAWLER_DB_NAME = 'fb_ads';          // Nguồn dữ liệu gốc từ crawler
const ANALYZER_DB_NAME = 'fb_ads_analyzer'; // Nơi lưu trữ dữ liệu đã phân tích

const ELASTICSEARCH_URL = process.env.ELASTICSEARCH_URL || 'http://localhost:9200';
const ELASTIC_INDEX = process.env.ELASTICSEARCH_INDEX || 'fb_ads_analyzer';


// ===== UTILS =====
function normalize(text) {
  return text?.toLowerCase().replace(/\s+/g, ' ').trim();
}

// Bỏ dấu tiếng Việt (để chuẩn hóa mã nước, không đụng text gốc).
function stripDiacritics(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

// Bỏ URL + SĐT + dòng địa chỉ khỏi text trước khi gom nhóm/phân loại
// (PR #18). Cùng 1
// creative chạy ở nhiều showroom chỉ khác link đăng ký/địa chỉ/SĐT ở
// cuối text (vd 4 ad Kingsport "Tâm lý chung cha mẹ lớn tuổi..." khác
// nhau mỗi dòng địa chỉ + SĐT, retest 07/11) — không strip thì mỗi bản
// thành 1 nhóm riêng, list + similar hiện trùng creative. Dòng
// "Địa chỉ: ..." bị bỏ từ đó đến hết text (địa chỉ luôn nằm cuối text
// liên hệ). Nhãn trước SĐT ("điện thoại:", "hotline:") cũng bỏ cùng
// số, nếu không nhãn đó vẫn kéo ad ghế massage sang ngành electronics.
// Regex số điện thoại
// cố tình hẹp (bắt đầu 0/+84 hoặc (0xxx), 9-10 chữ số, cho phép
// khoảng trắng/dấu chấm/gạch giữa các số) để giá tiền ("5.490.000",
// "199.000đ") không bị strip nhầm.
const PHONE_LABEL = '(?:điện thoại|hotline|sđt|tel\\.?|liên hệ)';
const URL_RE = /https?:\/\/\S+|www\.\S+/gi;
const PHONE_RE = new RegExp(
  `(?:${PHONE_LABEL}\\s*:?\\s*)?(?:\\+84|0)(?:[\\s.()-]*\\d){9,10}` +
  `|(?:${PHONE_LABEL}\\s*:?\\s*)?\\(\\d{3,4}\\)[\\s.]*\\d{3,4}[\\s.]*\\d{3,4}`, 'gi');
function stripUrlsAndPhones(text) {
  return String(text || '')
    .replace(URL_RE, ' ')
    .replace(/địa chỉ\s*:?.*$/i, ' ')
    .replace(PHONE_RE, ' ');
}

// Text chuẩn để gom nhóm duplicate: strip URL/SĐT rồi chỉ lấy 300 ký
// tự đầu. Cùng creative khác nhau mỗi chi tiết cuối (địa chỉ/SĐT/link
// showroom) vẫn chung 1 nhóm; 300 ký tự (~50 từ) đủ dài để 2 creative
// khác nhau khó trùng prefix ngẫu nhiên. Chỉ dùng cho GROUP KEY +
// đếm trùng text, không thay text hiển thị.
const GROUP_TEXT_PREFIX_LEN = 300;
function canonicalGroupText(text) {
  const cleaned = stripUrlsAndPhones(text).replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, GROUP_TEXT_PREFIX_LEN);
}

// Bảng tên nước -> mã ISO (đồng bộ COUNTRY_NAME_MAP trong searchApi.js;
// đổi ở đây thì đổi cả bên kia). Khóa đã strip dấu + chữ thường.
const COUNTRY_NAME_TO_CODE = {
  'viet nam': 'vn', vietnam: 'vn', vn: 'vn',
  'hoa ky': 'us', 'united states': 'us', usa: 'us', us: 'us',
  my: 'us', // từ 'Mỹ' strip dấu — chỉ tới được đây khi raw KHÔNG phải mã 'MY' (mã ISO được ưu tiên ở dưới)
  'nhat ban': 'jp', japan: 'jp', jp: 'jp',
  'thai lan': 'th', thailand: 'th', th: 'th',
  campuchia: 'kh', cambodia: 'kh', kh: 'kh',
  lao: 'la', laos: 'la', la: 'la',
  philippines: 'ph', 'phi lip pin': 'ph', ph: 'ph',
  malaysia: 'my', 'ma lai xi a': 'my',
  indonesia: 'id', 'in do ne xi a': 'id', id: 'id',
  singapore: 'sg', 'xin ga po': 'sg', sg: 'sg',
  'han quoc': 'kr', korea: 'kr', 'south korea': 'kr', kr: 'kr',
  anh: 'gb', 'united kingdom': 'gb', uk: 'gb', gb: 'gb',
  duc: 'de', germany: 'de', de: 'de',
  phap: 'fr', france: 'fr', fr: 'fr',
  canada: 'ca', ca: 'ca',
  uc: 'au', australia: 'au', au: 'au',
  brazil: 'br', br: 'br',
  mexico: 'mx', mx: 'mx',
  uae: 'ae', 'cac tieu vuong quoc a rap': 'ae', ae: 'ae',
  'dai loan': 'tw', taiwan: 'tw', tw: 'tw',
  'hong kong': 'hk', hk: 'hk',
  'trung quoc': 'cn', china: 'cn', cn: 'cn',
  'an do': 'in', india: 'in', in: 'in',
  'tay ban nha': 'es', spain: 'es', es: 'es',
  y: 'it', italy: 'it', it: 'it',
  'ha lan': 'nl', netherlands: 'nl', nl: 'nl',
  nga: 'ru', russia: 'ru', ru: 'ru',
  'tho nhi ky': 'tr', turkey: 'tr', tr: 'tr',
};
const COUNTRY_CODES = new Set(Object.values(COUNTRY_NAME_TO_CODE));

// Giá trị country thô (vd 'USA', 'United States', 'Việt Nam', 'MY') ->
// mã ISO chữ thường ('us', 'vn', 'my'), hoặc null nếu không nhận ra /
// là 'ALL' (mặc định "mọi nước" của crawler, không phải 1 nước).
// Mã ISO 2 chữ đúng dạng được ưu tiên trước bảng tên để 'MY' (Malaysia)
// không bị nuốt thành 'us' do 'Mỹ' strip dấu cũng ra 'my'.
function canonicalizeCountryValue(raw) {
  const t = String(raw == null ? '' : raw).trim();
  if (!t) return null;
  const upper = t.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper) && COUNTRY_CODES.has(upper.toLowerCase())) return upper.toLowerCase();
  const key = stripDiacritics(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!key || key === 'all') return null;
  return COUNTRY_NAME_TO_CODE[key] || null;
}

// Suy luận nước dự phòng (2026-11-04): CHỈ dùng khi countries_lower RỖNG
// (không có dữ liệu nước thật từ Meta). KHÔNG BAO GIỜ ghi đè dữ liệu thật:
// ad đã có nhãn Meta (kể cả 'us' cho ad tiếng Việt nhắm kiều bào) giữ nguyên.
// Suy ra 'vn' khi có tín hiệu tiếng Việt đủ mạnh:
//   - domain .vn, hoặc giá tiền VND (số + ₫/đ/VNĐ),
//   - hoặc >= 3 ký tự dấu MẠNH đặc trưng tiếng Việt (dấu mũ/nón/móc/nặng
//     mà tiếng Pháp/Tây Ban Nha/Bồ Đào Nha không dùng: ắ ộ ự ả ...),
//   - hoặc >= 1 ký tự dấu mạnh + >= 1 cụm từ bán hàng tiếng Việt,
//   - hoặc >= 2 cụm từ bán hàng tiếng Việt khác nhau.
// Dấu YẾU ã/õ tách riêng, không bao giờ tự kích hoạt: Bồ Đào Nha dùng
// 2 dấu này rất nhiều (mãe, milhões, união) nên trước đây ad tiếng Bồ
// bị đếm nhầm thành tiếng Việt (xác minh 29/11/2026, ad "Ns-rk-09").
// Kết quả suy luận luôn đánh dấu country_inferred=true để phân biệt với
// nhãn Meta. migrate-analyzer-fields.cjs có bản copy giống hệt (dùng
// normalizeText thay cho normalize): đổi quy tắc thì đổi cả 2 chỗ.
const VIETNAMESE_STRONG_MARK_CHARS = /[ăắằẳẵặấầẩẫậđếềểễệốồổỗộớờởỡợứừửữựảạẻẽẹỉĩịỏọủũụỷỹỵ]/g;
const VIETNAMESE_WEAK_MARK_CHARS = /[ãõ]/g;
const VIETNAMESE_MARKERS = [
  'mua ngay', 'giam gia', 'freeship', 'mien phi van chuyen', 'giao hang',
  'toan quoc', 'dat hang', 'lien he', 'chinh hang', 'bao hanh', 'gia chi',
  'con hang', 'hotline', 'zalo', 'tiki', 'ship cod', 'kuyen mai', 'tu van',
  'mien phi', 'dat lich', 'xem them', 'mua sam', 'thanh toan', 'nhan hang',
  'uu dai', 'ho tro', 'cham soc', 'mua 1 tang 1', 'sale soc', 'tri mun',
  'noi that', 'thoi trang', 'gia dung', 'suc khoe', 'lam dep',
];
const VND_PRICE_RE = /\d[\d.,]*\s*(₫|đ|vnđ|vnd)(?!\p{L})/iu;

function inferCountryFromVietnamese(ad, domain) {
  const rawText = normalize(
    (ad.text || '') + ' ' + (ad.headline || '') + ' ' + (ad.description || '') + ' ' + (ad.page_name || '')
  ) || '';
  const dom = String(domain || ad.domain || extractDomain(ad.link) || '').toLowerCase();
  if (dom.endsWith('.vn')) return 'vn';
  if (VND_PRICE_RE.test(rawText)) return 'vn';
  const strongMarks = (rawText.match(VIETNAMESE_STRONG_MARK_CHARS) || []).length;
  if (strongMarks >= 3) return 'vn';
  const stripped = stripDiacritics(rawText).toLowerCase();
  let hits = 0;
  for (const m of VIETNAMESE_MARKERS) {
    if (m.includes(' ')) {
      if (stripped.includes(m)) hits++;
    } else {
      const esc = m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'u').test(stripped)) hits++;
    }
  }
  if ((strongMarks >= 1 && hits >= 1) || hits >= 2) return 'vn';
  return null;
}
// Các nước có bộ lọc riêng trên FE (27/11/2026, thêm Indo 03/12/2026):
// VN + Thái Lan + Campuchia + Lào + Indonesia. OTHER = phần còn lại
// (gồm EU/Mỹ và ad chưa có nhãn nước). Đổi danh sách này thì đổi cả
// SPECIFIC_COUNTRY_CODES trong searchApi.js.
const SPECIFIC_COUNTRY_CODES = ['vn', 'th', 'kh', 'la', 'id'];
function isOtherCountry(countriesLower) {
  return !SPECIFIC_COUNTRY_CODES.some((c) => countriesLower.includes(c));
}

// Suy luận nước Đông Nam Á theo script chữ (27/11/2026): chữ Khmer
// (U+1780-U+17FF) chỉ dùng ở Campuchia, chữ Thái (U+0E00-U+0E7F) ở Thái
// Lan, chữ Lào (U+0E80-U+0EFF) ở Lào — 3 script không trùng nhau nên đếm
// ký tự là đủ tin cậy. Tín hiệu phụ khi không có script: tên miền
// .kh/.th/.la, giá tiền theo tiền tệ bản địa (ký hiệu ₭ không nằm trong
// block Lào nên phải bắt riêng; ៛/฿ nằm trong block Khmer/Thái), mã điện
// thoại +855/+66/+856. Chỉ chạy khi countries_lower RỖNG (không ghi đè
// nhãn Meta), kết quả đánh dấu country_inferred=true như suy luận VN.
// Siết 29/11/2026 (phương án A): đếm script chỉ tính ký tự GỐC (bỏ dấu
// tổ hợp \p{M}) + guard chiếm ưu thế — ad spam ghép nhiều ngôn ngữ chứa
// hàng trăm dấu thanh Thái "๊" (U+0E4A) lặp lại từng bị gắn 'th' dù
// text toàn chữ Tây Tạng/CJK/Ả Rập. Nhánh script chỉ gắn nhãn khi script
// ĐNA thắng có >= 3 ký tự gốc VÀ không thua script phi-Latin khác nào
// trong cùng text (Latin/tiếng Anh trộn không tính vào guard). Nhánh
// giá/mã điện thoại giữ nguyên như cũ.
const KHMER_SCRIPT_RE = /[\u1780-\u17FF]/g;
const THAI_SCRIPT_RE = /[\u0E00-\u0E7F]/g;
const LAO_SCRIPT_RE = /[\u0E80-\u0EFF]/g;
const COMBINING_MARK_RE = /\p{M}/u;
// Đếm ký tự gốc của 1 script: ký tự khớp block trừ dấu tổ hợp (\p{M}).
// Khối dấu thanh lặp lại (vd "๊" U+0E4A trong ad spam) đếm = 0.
function countBaseScriptChars(text, re) {
  const matched = text.match(re) || [];
  let n = 0;
  for (const ch of matched) if (!COMBINING_MARK_RE.test(ch)) n++;
  return n;
}
// Các script phi-Latin khác dùng cho guard chiếm ưu thế (không gồm
// Latin: ad ĐNA thật trộn tiếng Anh là bình thường).
const OTHER_SCRIPT_RES = [
  /[\u4E00-\u9FFF\u3400-\u4DBF]/g, // CJK
  /[\u0600-\u06FF]/g, // Arabic
  /[\u0400-\u04FF]/g, // Cyrillic
  /[\u0900-\u097F]/g, // Devanagari
  /[\u0F00-\u0FFF]/g, // Tibetan
  /[\u0590-\u05FF]/g, // Hebrew
  /[\uAC00-\uD7AF]/g, // Hangul
  /[\u0370-\u03FF]/g, // Greek
  /[\u0980-\u09FF]/g, // Bengali
  /[\u0B80-\u0BFF]/g, // Tamil
];
const SEA_PRICE_RES = [
  { code: 'kh', re: /\d[\d.,]*\s*(៛|KHR)(?!\p{L})/iu },
  { code: 'th', re: /\d[\d.,]*\s*(฿|THB)(?!\p{L})/iu },
  { code: 'la', re: /\d[\d.,]*\s*(₭|LAK)(?!\p{L})/iu },
];
const SEA_PHONE_RES = [
  { code: 'kh', re: /\+855[\s.\-]?\d/ },
  { code: 'th', re: /\+66[\s.\-]?\d/ },
  { code: 'la', re: /\+856[\s.\-]?\d/ },
];
function inferCountryFromSeaScript(ad, domain) {
  const rawText = normalize(
    (ad.text || '') + ' ' + (ad.headline || '') + ' ' + (ad.description || '') + ' ' + (ad.page_name || '')
  ) || '';
  const dom = String(domain || ad.domain || extractDomain(ad.link) || '').toLowerCase();
  if (dom.endsWith('.kh')) return 'kh';
  if (dom.endsWith('.th')) return 'th';
  if (dom.endsWith('.la')) return 'la';
  const counts = [
    { code: 'kh', n: countBaseScriptChars(rawText, KHMER_SCRIPT_RE) },
    { code: 'th', n: countBaseScriptChars(rawText, THAI_SCRIPT_RE) },
    { code: 'la', n: countBaseScriptChars(rawText, LAO_SCRIPT_RE) },
  ].sort((a, b) => b.n - a.n);
  if (counts[0].n >= 3) {
    const otherMax = Math.max(0, ...OTHER_SCRIPT_RES.map((re) => countBaseScriptChars(rawText, re)));
    if (counts[0].n >= otherMax) return counts[0].code;
  }
  for (const { code, re } of SEA_PRICE_RES) {
    if (re.test(rawText)) return code;
  }
  for (const { code, re } of SEA_PHONE_RES) {
    if (re.test(rawText)) return code;
  }
  return null;
}
// Suy luận Indonesia (03/12/2026): tiếng Indo dùng chữ Latin nên không
// đếm script được như TH/KH/LA — dùng tín hiệu từ vựng/giá/SĐT/domain.
// Marker MẠNH đặc trưng Indo (phân biệt với tiếng Mã Lai — từ Mã Lai như
// "penghantaran"/"percuma" cố ý không có trong danh sách), marker CHUNG
// là từ tiếng Indo phổ thông. Chỉ chạy khi countries_lower RỖNG, kết quả
// đánh dấu country_inferred=true như các suy luận khác. Hàm
// isIndonesianText dùng chung cho detectAdLanguage (hệ số spend).
const INDO_STRONG_MARKERS = [
  'gratis ongkir', 'ongkir', 'bayar di tempat', 'seluruh indonesia',
  'pengiriman', 'beli sekarang', 'jakarta', 'surabaya', 'bandung',
  'medan', 'semarang', 'yogyakarta', 'makassar', 'palembang',
  'kalimantan', 'sumatera', 'sulawesi', 'papua', 'jawa barat',
  'jawa timur', 'jawa tengah', 'garansi', 'amanah',
];
const INDO_GENERAL_MARKERS = [
  'untuk', 'dengan', 'yang', 'dari', 'ini', 'itu', 'anda', 'kami',
  'kita', 'bisa', 'juga', 'akan', 'tidak', 'sudah', 'lebih', 'produk',
  'kualitas', 'terbaik', 'murah', 'beli', 'jual', 'toko', 'kirim',
  'pesan', 'sekarang', 'hari ini', 'stok', 'resmi', 'asli',
  'terpercaya', 'diskon', 'promo',
];
const IDR_PRICE_RES = [/Rp\s?[\d][\d.,]*/i, /\d[\d.,]*\s*IDR(?!\p{L})/iu];
const INDO_PHONE_RE = /\+62[\s.\-]?\d/;
function countIndoMarkers(stripped) {
  const countIn = (markers) => {
    let n = 0;
    for (const m of markers) {
      if (m.includes(' ')) {
        if (stripped.includes(m)) n++;
      } else {
        const esc = m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'u').test(stripped)) n++;
      }
    }
    return n;
  };
  return { strong: countIn(INDO_STRONG_MARKERS), general: countIn(INDO_GENERAL_MARKERS) };
}
function isIndonesianText(stripped) {
  const { strong, general } = countIndoMarkers(stripped);
  return strong >= 2 || (strong >= 1 && general >= 2) || general >= 5;
}
function inferCountryFromIndonesian(ad, domain) {
  const rawText = normalize(
    (ad.text || '') + ' ' + (ad.headline || '') + ' ' + (ad.description || '') + ' ' + (ad.page_name || '')
  ) || '';
  const dom = String(domain || ad.domain || extractDomain(ad.link) || '').toLowerCase();
  if (dom.endsWith('.id')) return 'id';
  if (IDR_PRICE_RES.some((re) => re.test(rawText))) return 'id';
  if (INDO_PHONE_RE.test(rawText)) return 'id';
  const stripped = stripDiacritics(rawText).toLowerCase();
  if (isIndonesianText(stripped)) return 'id';
  return null;
}
function extractDomain(url) {
  try {
    return new URL(url).hostname.replace('www.', '');
  } catch {
    return null;
  }
}

// ===== SCORING CALCULATIONS =====
function calcDelta(history) {
  if (!history || history.length < 2) return 0;
  return history[history.length - 1].c - history[history.length - 2].c;
}

function calcSmoothDelta(history) {
  if (!history || history.length < 3) return 0;
  let sum = 0;
  for (let i = 1; i < history.length; i++) {
    sum += (history[i].c - history[i - 1].c);
  }
  return sum / (history.length - 1);
}

function calcBurst(history, window = 5) {
  if (!history || history.length < window) return 0;
  const slice = history.slice(-window);
  return slice[slice.length - 1].c - slice[0].c;
}

function calcGrowthFallback(ad, nowMs = Date.now()) {
  if (!ad.first_seen || !ad.seen_count) return 0;
  const ageHours = (nowMs - ad.first_seen) / (1000 * 3600);
  if (ageHours <= 0) return 0;
  return ad.seen_count / ageHours;
}

// Ad chạy > 35 ngày thì KHÔNG tính là "đang vít mạnh" nữa: điểm scaling
// tích lũy cả lịch sử (smooth trung bình toàn history, seen_count tổng,
// fallback seen/age) vẫn cao dù hiện tại chỉ chạy lai rai. Chặn điểm
// scaling LƯU TRỮ ở 11 (dưới ngưỡng SCALING HARD = 12) để cả filter
// scaling_level lẫn sort scaling_score đều loại ad cũ. Tổng score KHÔNG
// đổi (score dùng scalingScore gốc) — chỉ chặn field scaling lưu trữ.
const SCALING_HARD_MAX_RUN_DAYS = 35;
const SCALING_HARD_MAX_SCORE = 11;
function cappedScalingScore(scalingScore, runDaysRounded) {
  return runDaysRounded > SCALING_HARD_MAX_RUN_DAYS ? Math.min(scalingScore, SCALING_HARD_MAX_SCORE) : scalingScore;
}
function scalingLevelFor(scalingScore, runDaysRounded) {
  const s = cappedScalingScore(scalingScore, runDaysRounded);
  return s >= 12 ? '🚀 SCALING HARD' : s >= 6 ? '⚡ SCALING' : 'NORMAL';
}

// ===== PHÂN LOẠI NGÀNH NGHỀ =====
// value: mã chuẩn lưu trong field `industry` (API lọc theo đó, FE map theo
// value). PHẢI KHỚP với INDUSTRIES trong searchApi.js — đổi value ở đây thì
// đổi cả bên kia. keywords: cụm từ đã normalize (chữ thường, giữ dấu) để
// phân loại từ text + headline. Từ PR #18: CHẤM ĐIỂM thay vì khớp-trước-
// thắng — mỗi ngành cộng điểm (cụm nhiều từ = 2, từ đơn = 1), ngành điểm
// cao nhất thắng, hòa thì thứ tự mảng quyết định (beauty_health vẫn
// trước food_beverage nên "thực phẩm chức năng" hòa 2-2 vẫn về Làm đẹp).
// Khớp-trước-thắng cũ gán sai hàng loạt: "trà sữa" có chữ "kem" nên về
// Làm đẹp, "ghế massage" có chữ "thời trang" nên về Fashion (retest
// 07/11). Bảng này KHÔNG dùng cho hệ số spend
// (mInd) — mInd giữ nguyên 3 nhánh cũ trong estimateSpendAndReach để không
// đổi số spend đã tính (vd: "thực phẩm chức năng" phân loại beauty_health
// nhưng mInd vẫn 1.0 như cũ).
const INDUSTRY_CATEGORIES = [
  { value: 'beauty_health', keywords: ['mỹ phẩm', 'skincare', 'trị mụn', 'kem', 'serum', 'dược', 'thuốc', 'vitamin', 'beauty', 'health', 'thực phẩm chức năng', 'thực phẩm bảo vệ sức khỏe', 'viên uống', 'collagen', 'giảm cân', 'spa', 'làm đẹp', 'sữa rửa mặt', 'kem chống nắng', 'dầu gội', 'trị nám', 'mọc tóc', 'sữa tắm', 'nước hoa', 'son môi', 'kem dưỡng', 'mặt nạ', 'kem đánh răng', 'bàn chải đánh răng', 'đồ dùng cá nhân', 'ghế massage', 'máy massage', 'massage', 'máy chạy bộ', 'xe đạp tập', 'máy tập', 'yoga'] },
  { value: 'electronics', keywords: ['điện thoại', 'iphone', 'samsung', 'laptop', 'macbook', 'tai nghe', 'airpods', 'đồng hồ thông minh', 'smartwatch', 'apple watch', 'máy tính bảng', 'ipad', 'loa bluetooth', 'camera', 'flycam', 'sạc dự phòng', 'bàn phím', 'chuột gaming', 'phụ kiện điện thoại'] },
  { value: 'fashion', keywords: ['thời trang', 'quần áo', 'giày', 'túi', 'đồng hồ', 'fashion', 'wear', 'váy', 'đầm', 'áo dài', 'sneaker', 'dép', 'quần jean', 'áo khoác', 'túi xách', 'giày dép', 'mũ', 'khăn choàng', 'thắt lưng', 'kính râm', 'trang sức', 'vòng cổ', 'nhẫn', 'bông tai', 'đồ lót', 'đồ ngủ'] },
  { value: 'home_living', keywords: ['nội thất', 'sofa', 'bàn ghế', 'đèn', 'chăn ga', 'gối', 'rèm', 'vệ sinh', 'làm sạch', 'tẩy rửa', 'nước giặt', 'nước rửa chén', 'lau nhà', 'hút bụi', 'máy lọc nước', 'máy lọc không khí', 'đồ gia dụng', 'nhà bếp', 'xoong', 'chảo', 'gia dụng', 'đồ trang trí', 'trang trí', 'decor', 'tranh treo tường', 'gương trang trí', 'thảm trải', 'nến thơm', 'lọ hoa', 'nồi', 'bình giữ nhiệt', 'hộp đựng', 'dụng cụ nhà bếp', 'kệ', 'giá treo'] },
  { value: 'food_beverage', keywords: ['nhà hàng', 'quán ăn', 'đồ ăn', 'thực phẩm', 'bánh', 'kẹo', 'cà phê', 'trà sữa', 'đồ uống', 'yến sào', 'hải sản', 'đặc sản', 'ăn vặt', 'thịt bò', 'gạo', 'mật ong', 'hạt dinh dưỡng', 'gia vị', 'nước mắm', 'trà'] },
  { value: 'toys', keywords: ['đồ chơi', 'đồ chơi trẻ em', 'lego', 'mô hình', 'búp bê', 'gấu bông', 'xe đồ chơi', 'xếp hình', 'thú nhồi bông', 'robot đồ chơi', 'đồ chơi giáo dục', 'bộ xếp hình'] },
  { value: 'plants', keywords: ['hạt giống', 'cây giống', 'cây cảnh', 'cây ăn quả', 'giống cây', 'hạt rau', 'phân bón', 'chậu cây', 'cây trồng', 'rau giống', 'hoa giống'] },
  { value: 'real_estate', keywords: ['bất động sản', 'nhà đất', 'căn hộ', 'chung cư', 'đất nền', 'biệt thự', 'nhà phố', 'shophouse', 'cho thuê nhà', 'bán nhà', 'dự án căn hộ'] },
  { value: 'finance', keywords: ['tài chính', 'đầu tư', 'crypto', 'forex', 'bank', 'ngân hàng', 'chứng khoán', 'cổ phiếu', 'vay vốn', 'vay tiền', 'bảo hiểm', 'tín dụng', 'coin', 'bitcoin', 'trading', 'lãi suất', 'thẻ tín dụng', 'vay nhanh', 'vay online', 'giải ngân', 'hạn mức', 'vay tiêu dùng', 'vay trả góp', 'duyệt vay', 'vay không thế chấp', 'vay tín chấp', 'vay thế chấp', 'khoản vay', 'vay tiền mặt', 'cho vay'] },
  { value: 'education', keywords: ['khóa học', 'học tiếng anh', 'đào tạo', 'tuyển sinh', 'luyện thi', 'ielts', 'toeic', 'học online', 'gia sư', 'du học', 'kỹ năng'] },
  { value: 'automotive', keywords: ['ô tô', 'xe hơi', 'xe máy', 'xe điện', 'phụ kiện ô tô', 'độ xe', 'lốp xe', 'bảo dưỡng xe', 'mua bán xe', 'xe tải'] },
  { value: 'pets', keywords: ['thú cưng', 'thức ăn cho chó', 'thức ăn cho mèo', 'cát mèo', 'phụ kiện thú cưng', 'spa thú cưng', 'chó', 'mèo'] },
  { value: 'travel', keywords: ['du lịch', 'tour', 'vé máy bay', 'khách sạn', 'resort', 'nghỉ dưỡng', 'combo du lịch', 'visa', 'hộ chiếu', 'vé tham quan'] },
  { value: 'entertainment', keywords: ['game', 'trò chơi', 'phim', 'ca nhạc', 'concert', 'vé xem phim', 'truyện', 'livestream', 'giải trí', 'pubg', 'liên quân', 'nạp game', 'truyện tranh', 'tiểu thuyết', 'webtoon', 'manhwa', 'manga', 'anime', 'hoạt hình', 'truyền hình', 'gameshow', 'chương trình truyền hình', 'show truyền hình', 'phim hoạt hình', 'phim bộ', 'phim lẻ', 'esports', 'streamer', 'ngôn tình', 'xem phim', 'đọc truyện', 'thể thao điện tử', 'game thủ', 'chương trình thực tế', 'truyền hình thực tế', 'reality show', 'chương trình sinh tồn', 'survival show'] },
  { value: 'gambling', keywords: ['casino', 'cá cược', 'cá độ', 'nhà cái', 'tài xỉu', 'xóc đĩa', 'bắn cá', 'nổ hũ', 'lô đề', 'đánh bài', 'đánh bạc', 'cờ bạc', 'sòng bạc', 'sòng bài', 'xổ số', 'game bài', 'bài online', 'quay hũ', 'đổi thưởng', 'baccarat', 'roulette', 'blackjack', 'jackpot', 'betting', 'slots', 'đánh lô', 'số đề', 'chơi bài', 'cá độ bóng đá', 'kèo bóng', 'đá gà', 'poker'] },
  { value: 'other', keywords: [] },
];

function industryKeywordMatch(fullText, keyword) {
  // Cụm nhiều từ: khớp chuỗi con như cũ. Từ đơn: phải khớp NGUYÊN TỪ
  // (ranh giới không phải chữ/số, Unicode-aware) — trước đây includes()
  // làm 'kem'/'spa'/'tour'/'game' bắt nhầm cả từ khác chứa chúng, và
  // beauty_health đứng đầu nên gán sai hàng loạt (test UI 03/11: ad bất
  // động sản, sàn gym, đồ điện đều bị gán "Làm đẹp & Sức khỏe").
  if (keyword.includes(' ')) return fullText.includes(keyword);
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(fullText);
}

// Khớp nguyên từ (ranh giới Unicode), dùng chung cho các veto: \b của
// JS là ranh giới ASCII nên từ có dấu (vd "tuyển") cần mẫu này mới
// không bắt nhầm từ chứa nó.
function containsWholeWord(text, phrase) {
  const esc = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'u').test(text);
}

// Veto trước khi chấm điểm (PR #18):
// - Ad tuyển dụng không phải ad sản phẩm (không có ngành "việc làm"):
//   "tuyển dụng nhân viên spa" bị gán Làm đẹp chỉ vì chữ "spa".
const JOB_AD_WORDS = ['tuyển dụng', 'tuyển nhân viên', 'ứng tuyển', 'cần tuyển', 'tuyển gấp'];
// - Chăn nuôi/thú y: "thuốc trị ho cho heo" chứa "thuốc" nhưng không
//   phải Làm đẹp & Sức khỏe.
const LIVESTOCK_WORDS = ['heo', 'lợn', 'gà', 'vịt', 'trâu', 'bò', 'dê', 'chăn nuôi', 'thú y', 'trang trại', 'thức ăn chăn nuôi'];
// - "đầu tư cho sức khỏe" không phải Tài chính: finance chỉ được tính
//   khi có từ khóa tài chính khác ngoài "đầu tư", hoặc không có ngữ
//   cảnh sức khỏe/cơ thể.
const HEALTH_CONTEXT_WORDS = ['sức khỏe', 'cơ thể', 'massage', 'thư giãn', 'làm đẹp', 'giảm cân'];
// Cum tu MANH chi ro ad la phim/drama (xem phim, long tieng, vietsub...).
// Dung de dua phim ve dung nganh entertainment truoc khi cham diem.
// 13/11: bo 'full hd' (TV/monitor/camera san pham nao cung ghi Full HD —
// truoc day chi ha rank, gio hide_entertainment bat mac dinh nen gán
// nham se AN MAT ad san pham); 'tập \d+' them guard khong tinh khi sau
// so la don vi thoi gian ('tập 30 phút' la gym, khong phai tap phim).
const MOVIE_STRONG_PATTERNS = [
  /xem phim|lồng tiếng|thuyết minh|vietsub|phim bộ|phim lẻ|phim chiếu rạp|rạp chiếu phim|phim hành động|phim tình cảm|phim hài|phim kinh dị|tập \d+\b(?!\s*(phút|phut|giờ|gio|giây|giay))|chương \d+|phụ đề|phim mới|tiểu thuyết|ngôn tình|love story|romance novel|romance story|behind the scenes|movie scene|film scene|drama scene|love scene|cảnh phim|cảnh quay|phân cảnh/i,
  /watch (a |the )?movie|full movie|tv series|tv show|netflix|\bepisode\b|\bdubbed\b|\bsubtitle\b|\btrailer\b|\bcinema\b|\bstreaming\b/i,
];
// Tu don/cum ngan chi ro phim/truyen — phai khop NGUYEN TU (containsWholeWord,
// Unicode-aware): 'drama' dang substring se bat nham 'dramatic' (mi gia),
// 'tap' bat nham 'luyen tap', 'chuong' bat nham 'chuong trinh khuyen mai'.
// 'love'/'scene' dung mot minh KHONG bat (ad san pham nao cung 'you'll love
// this', 'photo scene') — chi bat cum 'love story', 'love scene',
// 'movie/film/drama scene' (trong MOVIE_STRONG_PATTERNS).
const MOVIE_WORDS = ['drama', 'phim', 'film', 'truyện', 'movie', 'cinema', 'episode', 'chapter'];
// Cum tieng Trung chi ro phim/truyen — tieng Trung khong co dau cach nen
// khong dung whole-word duoc, dung includes(); chi lay cum >= 2 ky tu,
// du dac hieu ('剧' mot ky tu thi khong lay vi bat nham qua nhieu).
const MOVIE_ZH_PHRASES = ['电影', '电视剧', '韩剧', '泰剧', '日剧', '美剧', '爱情剧', '追剧', '看剧', '剧情', '全集', '大结局', '短剧', '网剧', '言情', '小说', '漫画', '动漫', '在线观看', '免费观看'];
// Veto: 'phim'/'film' trong nghia SAN PHAM (dan kinh, bao ve man hinh,
// may anh film) — gap cum nay thi tu 'phim'/'film' khong duoc tinh la
// dau hieu phim nua (cac dau hieu khac nhu drama/truyen/ZH van tinh).
const PRODUCT_FILM_PHRASES = ['phim cách nhiệt', 'phim dán', 'dán phim', 'phim bảo vệ', 'phim chống nắng', 'phim chống nóng', 'miếng dán', 'film camera', 'camera film', 'window film', 'screen film', 'protective film', 'photo film', '35mm film', 'film roll', 'cuộn film'];
// Page chuyen truyen/phim (app doc truyen, short drama): ad cua page nay
// thuong chi co doan truyen (khong tu khoa phim trong text) nen bat theo
// ten page. Chi ten app/cum dac hieu; 'phim'/'drama'/'truyện' trong ten
// page phai la nguyen tu.
const STORY_PAGE_NAMES = ['dreame', 'goodnovel', 'webnovel', 'noveltoon', 'mangatoon', 'pocket fm', 'dramabox', 'reelshort', 'shorttv', 'drama box', 'short drama', 'love story'];
function hasProductFilmPhrase(text) {
  return PRODUCT_FILM_PHRASES.some((p) => text.includes(p));
}
function isStoryOrMoviePage(pageName) {
  const name = normalize(pageName || '');
  if (!name) return false;
  if (STORY_PAGE_NAMES.some((p) => name.includes(p))) return true;
  return ['phim', 'drama', 'truyện'].some((w) => containsWholeWord(name, w));
}
function hasMovieSign(text) {
  if (MOVIE_STRONG_PATTERNS.some((re) => re.test(text))) return true;
  if (MOVIE_ZH_PHRASES.some((p) => text.includes(p))) return true;
  const filmGated = !hasProductFilmPhrase(text);
  return MOVIE_WORDS.some((w) => {
    if ((w === 'phim' || w === 'film') && !filmGated) return false;
    return containsWholeWord(text, w);
  });
}

// ===== PHIM/TRUYỆN NGẮN AI: TÍN HIỆU DOMAIN/LINK/PAGE =====
// Ba ad production 27/12 (cdnovel/readshort/reelshort) lọt hide_entertainment
// vì classifier cũ chỉ nhìn text/headline: text truyện tiếng Anh không có
// token phim/drama, page dùng tên người ngẫu nhiên, ad đầu còn rỗng text.
// Tín hiệu nền tảng/link dưới đây là bằng chứng mạnh; chỉ nhường khi ad có
// bằng chứng bán sản phẩm thật rõ (CTA mua + giá/COD/khuyến mãi, hoặc funnel
// ECOM/DROPSHIP kèm giá) để không ẩn nhầm merch/sản phẩm nhắc film/drama.
const SHORT_DRAMA_PLATFORM_TOKENS = [
  'cdnovel', 'readshort', 'reelshort', 'blinkdrama', 'dramawave',
  'shortreels', 'addictive dramas', 'addictivedramas',
  // Audit OTHER 27/12: cac nen tang nay chiem phan lon 31/129 ad sot sau
  // PR #89 (NetShort/H5Short/LikeShort/Joy*/Reel*/DramaBox...). Token du
  // dac hieu de bat domain/page/link; product rescue ben duoi van uu tien.
  'netshort', 'h5short', 'likeshort', 'taponland', 'joyreadland',
  'joyreels', 'joydramaland', 'bestnovelapp', 'reelvory', 'reelhush',
  'bestreels', 'dramabox', 'storymatrix', 'novelbinger', 'flarenovel',
  'joyshort', 'dramapeak', 'reelnowtv', 'honeytvs', 'shortvflix',
  'listencurve', 'wepbook', 'novelreadingstation', 'pomelonovel',
  'moonplaye', 'goodreels', 'reeldrama', 'toonshort', 'velareels',
  // Test production 28/12: 3 nguon con sot sau PR #90 o OTHER/global.
  'favordrama', 'lightreader', 'shortmax', 'shorttv',
];
const SHORT_DRAMA_URL_SIGNALS = [
  'book_id=', 'chapter_id=', 'booksadvpage', '/drama/', '/dramas/',
  '/short-drama', '/shortdrama', 'short_drama', 'drama_id=',
  'h5-book', 'book-share', 'netshort-h5', '/series/', '/episode/',
  '/episodes/', 'bookid=', 'chapterid=', 'novel_id=', 'story_id=',
  'episode_id=', 'shortplay', 'channel/drama',
];
// Play Store/App Store chi xet package/app slug, khong chan toan bo store:
// app san pham/game/tien ich van qua, app truyen/phim ngan thi entertainment.
const SHORT_DRAMA_APP_PACKAGE_TOKENS = [
  'shortdrama', 'shortstory', 'minidrama', 'dramabox', 'reelshort',
  'netshort', 'storymatrix', 'novelbinger', 'flarenovel', 'toonshort',
  'velareels', 'comnewleafappandroidvictor',
];
// Dấu hiệu đa ngữ Bryan chốt 13/11 (drama/love/phim/film/scene VI/EN/ZH).
// Đây là tín hiệu yếu: cần >= 2 nhóm khác nhau và không có bằng chứng
// sản phẩm mạnh mới kết luận, tránh ẩn máy quay phim/áo love/trang trí scene.
const SHORT_DRAMA_TEXT_GROUPS = [
  ['phim', 'film', 'movie', 'movies', 'cinema', '电影', '短剧', '电视剧'],
  ['drama', 'dramas', 'kịch', '剧', '剧情'],
  ['truyện', 'novel', 'chapter', 'episode', 'tập phim', 'chương', '小说', '章节'],
  ['love story', 'romance', 'ngôn tình', 'tình yêu', '爱情', '恋爱'],
  ['scene', 'cảnh phim', 'phân cảnh', '场景'],
  ['watch now', 'xem ngay', 'đọc ngay', 'read now', 'continue watching', '继续观看'],
];
const STRONG_PRODUCT_CTAS = ['shop now', 'mua ngay', 'đặt hàng', 'order now', 'buy now', 'add to cart', 'thêm vào giỏ'];
const STRONG_PRODUCT_TOKENS = ['cod', 'freeship', 'miễn phí vận chuyển', 'giảm giá', '% off', 'flash sale', 'mua 1 tặng 1', 'khuyến mãi', 'giao hàng', 'đặt hàng'];
const PRICE_SIGNAL_RE = /(?:[$€£¥₫]|\b(?:usd|vnd|vnđ|k|nghìn|triệu)\b)\s*\d|\d[\d.,]*\s*(?:[$€£¥₫]|\b(?:usd|vnd|vnđ|k|nghìn|triệu)\b)/iu;

function compactSignalText(value) {
  return stripDiacritics(String(value || '')).toLowerCase().replace(/[^a-z0-9]+/g, '');
}
function hasStrongProductEvidence(ad, funnel) {
  const text = normalize((ad.text || '') + ' ' + (ad.headline || '') + ' ' + (ad.description || '')) || '';
  const cta = String(ad.cta || '').toLowerCase().trim();
  const hasShopCta = STRONG_PRODUCT_CTAS.some((c) => cta === c || cta.includes(c));
  const hasProductToken = STRONG_PRODUCT_TOKENS.some((t) => text.includes(t));
  const hasPrice = PRICE_SIGNAL_RE.test(text);
  return (hasShopCta && (hasPrice || hasProductToken))
    || ((funnel === 'ECOM' || funnel === 'DROPSHIP') && hasPrice && hasProductToken);
}
function detectShortDramaEntertainment(ad, funnel) {
  if (!ad || hasStrongProductEvidence(ad, funnel)) return false;
  const rawLink = String(ad.link || ad.landing_url || ad.destination_url || '');
  let decodedLink = rawLink;
  try { decodedLink = decodeURIComponent(rawLink); } catch {}
  const link = decodedLink.toLowerCase();
  const domain = String(ad.domain || extractDomain(rawLink) || '').toLowerCase();
  const page = normalize(ad.page_name || '') || '';
  const compactHaystack = compactSignalText(domain + ' ' + page + ' ' + link);
  if (SHORT_DRAMA_PLATFORM_TOKENS.some((t) => compactHaystack.includes(compactSignalText(t)))) return true;
  if (SHORT_DRAMA_URL_SIGNALS.some((t) => link.includes(t))) return true;
  const isAppStoreLink = /(?:play\.google\.com|apps\.apple\.com|itunes\.apple\.com)/.test(link);
  if (isAppStoreLink) {
    const compactLink = compactSignalText(link);
    if (SHORT_DRAMA_APP_PACKAGE_TOKENS.some((t) => compactLink.includes(t))) return true;
    if (compactLink.includes('novel')
      && ['drama', 'story', 'romance'].some((t) => compactLink.includes(t))) return true;
  }
  const text = normalize((ad.text || '') + ' ' + (ad.headline || '') + ' ' + (ad.description || '') + ' ' + page) || '';
  const groupsHit = SHORT_DRAMA_TEXT_GROUPS.filter((group) =>
    group.some((t) => t.length <= 2 ? text.includes(t) : containsWholeWord(text, t))).length;
  return groupsHit >= 2;
}

function classifyIndustry(ad) {
  if (detectShortDramaEntertainment(ad)) return 'entertainment';
  const fullText = normalize((ad.text || '') + ' ' + (ad.headline || ''));
  // Phim ve dung nganh entertainment NGAY (truoc khi cham diem): ad phim
  // co text mo ta dien vien/trang phuc/canh dep nen hay bi cham diem
  // beauty_health cao hon entertainment -> nhay vao ngach thoi trang/lam dep.
  if (isStoryOrMoviePage(ad.page_name) || hasMovieSign(fullText)) return 'entertainment';
  // Tín dụng về đúng ngành finance NGAY (trước khi chấm điểm): ad vay hay
  // nhắc đồ mua sắm ('vay mua túi xách', 'tiền đầy túi') nên hay bị chấm
  // điểm fashion cao hơn finance, hoặc hòa điểm thì fashion (đứng trước)
  // thắng. Xem fix 18/11.
  if (hasCreditSign(ad)) return 'finance';
  // Strip URL + SĐT trước: "điện thoại: (0277) 6501 424" ở cuối ad ghế
  // massage từng kéo cả ad sang electronics.
  const cleanText = normalize(stripUrlsAndPhones(fullText));
  if (JOB_AD_WORDS.some((w) => containsWholeWord(cleanText, w))) return 'other';
  const hasLivestock = LIVESTOCK_WORDS.some((w) => containsWholeWord(cleanText, w));
  const hasHealthContext = HEALTH_CONTEXT_WORDS.some((w) => containsWholeWord(cleanText, w));
  let best = null;
  let bestScore = 0;
  let bestSpec = 0;
  for (const cat of INDUSTRY_CATEGORIES) {
    let score = 0;
    let spec = 0;
    for (const k of cat.keywords) {
      if (industryKeywordMatch(cleanText, k)) { score += k.includes(' ') ? 2 : 1; spec += k.length; }
    }
    if (cat.value === 'beauty_health' && hasLivestock) { score = 0; spec = 0; }
    if (cat.value === 'finance' && score > 0) {
      const otherFinanceHit = cat.keywords.some((k) => k !== 'đầu tư' && industryKeywordMatch(cleanText, k));
      if (!otherFinanceHit && industryKeywordMatch(cleanText, 'đầu tư') && hasHealthContext) { score = 0; spec = 0; }
    }
    // Điểm cao hơn thì thắng. Hòa điểm (04/12, BUG-3): ngành có tổng độ
    // dài từ khóa khớp lớn hơn (cụm cụ thể hơn, vd 'đồ gia dụng' > 'túi')
    // thắng thay vì ngành đứng trước trong mảng — trước đây hòa là
    // fashion (đứng trước home_living) thắng nên ad gia dụng hay bị
    // gắn Thời trang. Chỉ đổi kết quả khi hòa điểm thật; vẫn hòa cả
    // spec thì ngành đứng trước thắng như cũ.
    if (score > bestScore || (score === bestScore && score > 0 && spec > bestSpec)) {
      bestScore = score; bestSpec = spec; best = cat.value;
    }
  }
  return bestScore > 0 ? best : 'other';
}

// ===== PHÂN LOẠI KIỂU CREATIVE (ƯU TIÊN MUA SẮM) =====
// Heuristic DỰA TRÊN TEXT/HEADLINE/CTA/LINK — không phải phân tích hình ảnh.
// Meta/crawler không lưu kiểu hình (vẽ tay, AI, ảnh thật) nên ad nào ảnh
// truyện tranh/AI nhưng text viết như ad sản phẩm bình thường thì KHÔNG
// phân biệt được ở đây; muốn bắt đúng nhóm đó phải thêm phân loại ảnh
// (vision model) ở crawler, ngoài phạm vi bản này.
// - 'product' (rank 0): ad mua sắm/bán sản phẩm — CTA mua hàng, funnel
//   ECOM/DROPSHIP, hoặc có link/domain kèm từ giá/khuyến mãi/COD/freeship.
// - 'entertainment' (rank 2): ad thuần giải trí — game, truyện, phim,
//   nhạc, livestream giải trí, nội dung "tạo bởi AI". Từ "AI" đứng một
//   mình KHÔNG tính (sản phẩm công nghệ dùng AI thật vẫn là sản phẩm),
//   phải là cụm nội dung AI. 'anime'/'hoạt hình' chỉ tính khi kèm
//   xem/đọc/tập/phim.
// - 'credit' (rank 2): ad tín dụng/cho vay — cùng tầng giải trí: ẩn mặc
//   định, xuống cuối khi hiện. Check trước product để 'khuyến mãi' không
//   cứu nhầm (xem hasCreditSign).
// - 'other' (rank 1): còn lại — không loại, chỉ xếp giữa.
// Thứ tự: product thắng entertainment (ad bán hàng có nhắc game/truyện
// trong text nhưng có giá + COD vẫn là ad sản phẩm). Chỉ dùng để XẾP
// HẠNG trong preset, không lọc bỏ ad nào.
const CREATIVE_KINDS = {
  product: 0,
  other: 1,
  entertainment: 2,
  credit: 2,
  service: 2,
  gambling: 3,
  spam: 4,
};
const SHOP_CTAS = ['shop now', 'mua ngay', 'đặt hàng', 'mua hàng', 'order now', 'buy now', 'add to cart', 'thêm vào giỏ', 'đặt mua', 'mua sắm'];
const PRODUCT_TOKENS = ['cod', 'freeship', 'miễn phí vận chuyển', 'giảm giá', '% off', 'flash sale', 'chỉ còn', 'giá chỉ', 'mua 1 tặng 1', 'khuyến mãi', 'đặt hàng', 'sale'];
const ENTERTAINMENT_TOKENS = ['game', 'trò chơi', 'chơi game', 'phim', 'ca nhạc', 'concert', 'truyện', 'livestream', 'giải trí', 'anime', 'hoạt hình', 'webtoon', 'manhwa', 'manhua', 'manga', 'comic', 'tiểu thuyết', 'âm nhạc', 'xem phim', 'đọc truyện', 'truyền hình', 'gameshow', 'esports', 'streamer', 'phim hoạt hình', 'show truyền hình',
  // Hướng dẫn nấu ăn (04/12): chỉ cụm, không dùng 'nấu ăn' đứng một mình
  // (ad bán đồ bếp hay nhắc nấu ăn — product check chạy trước nên vẫn an toàn).
  'công thức nấu', 'cách nấu', 'hướng dẫn nấu', 'nấu ăn ngon', 'vào bếp', 'làm món', 'công thức món', 'recipe', 'how to cook', 'cooking tutorial', 'easy recipe', '菜谱', '做菜教程',
  // Chương trình thực tế / sinh tồn (04/12): chỉ cụm, không dùng 'sinh tồn'
  // hay 'hoang dã' đứng một mình (tránh bắt nhầm đồ dã ngoại/sinh tồn bán hàng).
  'chương trình thực tế', 'truyền hình thực tế', 'show thực tế', 'reality show', 'chương trình sinh tồn', 'show sinh tồn', 'survival show', 'sinh tồn nơi hoang dã', 'hoang dã sinh tồn', 'xem trọn bộ', 'tập mới nhất', 'full episode', '真人秀', '荒野求生'];
const AI_CONTENT_TOKENS = ['tạo bởi ai', 'ai tạo', 'video ai', 'ảnh ai', 'giọng ai', 'nhân vật ai', 'ai vẽ', 'deepfake', 'ai-generated', 'generated by ai', 'made with ai', 'do ai tạo', 'bằng ai'];
const ENTERTAINMENT_CTAS = ['play game', 'chơi game', 'chơi ngay', 'xem ngay', 'watch now'];

// ===== PHÁT HIỆN CỜ BẠC / LỪA ĐẢO (17/11) =====
// Ad cờ bạc + ad lừa đảo kiểu "khoe tiền" (video đếm tiền, text toàn
// sao ⭐, page tên vô nghĩa) PHẢI bị ẩn hẳn khỏi kết quả, không chỉ xếp
// sau như giải trí. Cơ chế: analyzer gán creative_kind mới ('gambling'
// rank 3, 'spam' rank 4); searchApi chặn cứng rank 3/4 bằng $in [0,1,2]
// nên kể cả tắt ẩn phim (?hide_entertainment=0) thì cờ bạc/spam vẫn
// không hiện. Chỉ dùng text/headline/CTA/link — video khoe tiền KHÔNG
// phân tích được bằng text (cần phân loại ảnh ở crawler); ad khoe tiền
// chỉ bắt được khi text/link có dấu hiệu dưới đây.
// - Cờ bạc: check TRƯỚC product (ad cờ bạc hay dùng 'khuyến mãi'/'ưu đãi'
//   để kéo nạp tiền nên check product sẽ cứu nhầm). Cụm mạnh thì luôn
//   tính; từ đơn mơ hồ (poker/casino có thể là sản phẩm thật như chip
//   poker, áo casino) chỉ tính khi KHÔNG có CTA mua hàng.
// - Spam: text gần như toàn emoji/sao ⭐, gần như không có chữ thật, và
//   không có tín hiệu mua/sản phẩm nào. Ad sản phẩm thật dùng nhiều emoji
//   vẫn có chữ + tín hiệu mua nên không lọt.
const GAMBLING_STRONG_PATTERNS = [
  /đánh bài|đánh bạc|cờ bạc|sòng bạc|sòng bài|cá cược|cá độ|nhà cái|tài xỉu|xóc đĩa|bắn cá|nổ hũ|lô đề|xổ số|game bài|bài online|chơi bài|quay hũ|game đổi thưởng|đổi thưởng|cá độ bóng đá|kèo bóng|đá gà|chọi gà|đánh lô|số đề|casino online|live casino|online casino|baccarat|roulette|blackjack|sicbo|rồng hổ|mậu binh|xì dách|xì tố|tiến lên|phỏm|tá lả|liêng|sâm lốc|bài cào|keno|bingo|craps/i,
  /free spins|slot machine|slot game|online casino|live casino|sportsbook|bookmaker|place a bet|bet on|win real money|win cash|real money casino|real money slots|texas hold|play poker|online poker|dragon tiger|sic bo/i,
  /赌场|赌博|博彩|百家乐|老虎机|彩票|体育博彩|赌球|扑克|轮盘|二十一点|骰宝|龙虎|捕鱼|炸金花|德州扑克|真人娱乐|电子游艺|棋牌|斗地主|牛牛/,
];
// Từ đơn: phải khớp NGUYÊN TỪ (containsWholeWord) và chỉ tính khi ad
// không có CTA mua hàng — 'poker'/'casino' có thể là tên sản phẩm thật.
const GAMBLING_WORDS = ['casino', 'poker', 'baccarat', 'roulette', 'blackjack', 'jackpot', 'lottery', 'slots', 'betting', 'gambling', 'keno', 'bingo', 'sicbo'];
// Tên miền trang cờ bạc: kiểm tra chuỗi con trong TÊN MIỀN (không check
// đường dẫn — tránh bắt nhầm trang sản phẩm như shop.com/chip-poker;
// không dùng 'bet' trần để tránh bắt nhầm 'alphabet'/'better').
const GAMBLING_URL_PATTERNS = ['casino', 'betting', 'slots', 'slot-machine', 'slotgame', 'poker', 'baccarat', 'roulette', 'blackjack', 'jackpot', 'lottery', 'sportsbook', 'gambling', '8xbet', '188bet', 'w88', 'fun88', 'm88', 'bk8', 'fb88', 'kubet', 'jun88', 'new88', 'shbet', 'v9bet', 'hi88', '1xbet', '22bet', 'melbet', 'parimatch', 'bet365', 'bwin', 'rollbit'];
// Thương hiệu cờ bạc trong TÊN PAGE (04/12, BUG-2): page cờ bạc thường
// để nguyên thương hiệu ở tên page ("Oxibet Casino", "Jamul Casino",
// "Sport & Casino - bet365 Nederland") trong khi text/CTA/link sạch nên
// detector cũ (chỉ text/headline/CTA/domain) bỏ sót. Chỉ lấy cụm
// thương hiệu không mơ hồ — không dùng 'bet'/'w88'/'m88' trần trong tên
// page để tránh bắt nhầm page bán hàng ("Betty Shop", "Shop M88" đồ
// gia dụng...). 'bet' NGUYÊN TỪ trong tên page thì tính ở nhánh từ đơn
// bên dưới (cùng tầng GAMBLING_WORDS, vẫn chịu veto CTA mua hàng).
const GAMBLING_PAGE_BRANDS = ['bet365', '188bet', '8xbet', '1xbet', '22bet', 'melbet', 'parimatch', 'sportsbook', 'kubet', 'shbet', 'v9bet', 'fb88', 'fun88', 'jun88', 'new88', 'hi88', 'rollbit'];
function hasGamblingSign(ad) {
  const text = normalize((ad.text || '') + ' ' + (ad.headline || ''));
  const cta = String(ad.cta || '').toLowerCase().trim();
  const link = String(ad.link || ad.landing_url || '').toLowerCase();
  const pageName = normalize(ad.page_name || '');
  if (GAMBLING_STRONG_PATTERNS.some((re) => re.test(text) || re.test(cta))) return true;
  // Chỉ check TÊN MIỀN (không check đường dẫn): tránh bắt nhầm trang
  // sản phẩm có đường dẫn chứa từ cờ bạc (vd shop.com/chip-poker).
  const linkDomain = extractDomain(link);
  if (linkDomain && GAMBLING_URL_PATTERNS.some((p) => linkDomain.includes(p))) return true;
  // Tên page: cụm mạnh + thương hiệu thì luôn tính (như text/domain);
  // từ đơn cờ bạc nguyên từ trong tên page tính ở nhánh dưới.
  if (pageName && GAMBLING_STRONG_PATTERNS.some((re) => re.test(pageName))) return true;
  if (pageName && GAMBLING_PAGE_BRANDS.some((p) => pageName.includes(p))) return true;
  const hasShopCta = SHOP_CTAS.some((c) => cta === c || cta.includes(c));
  if (hasShopCta) return false;
  return GAMBLING_WORDS.some((w) => containsWholeWord(text, w) || containsWholeWord(cta, w) || containsWholeWord(pageName, w))
    || containsWholeWord(pageName, 'bet');
}
// Emoji (kể cả ⭐ U+2B50) + ký tự biến thể/ZWJ đi kèm emoji.
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\uFE0F\u200D]/gu;
function isSpamCreative(ad) {
  const text = String(ad.text || '') + ' ' + String(ad.headline || '');
  if (!text.trim()) return false;
  const emojis = text.match(EMOJI_RE) || [];
  if (emojis.length < 15) return false;
  const nonEmoji = text.replace(EMOJI_RE, '').replace(/\s+/g, ' ').trim();
  if (nonEmoji.length >= 20) return false;
  if (hasBuySignal(ad)) return false;
  const fullText = normalize(text);
  if (PRODUCT_TOKENS.some((t) => fullText.includes(t))) return false;
  const cta = String(ad.cta || '').toLowerCase().trim();
  if (SHOP_CTAS.some((c) => cta === c || cta.includes(c))) return false;
  return true;
}

// ===== PHÁT HIỆN AD TÍN DỤNG / CHO VAY (18/11) =====
// Ad tín dụng (vay tiền, vay online, app vay...) KHÔNG phải ad sản phẩm:
// chúng phải xuống rank 2 cùng tầng giải trí (ẩn mặc định, xuống cuối
// khi hiện) và về đúng ngành finance — không được lọt vào Thời trang.
// Cơ chế giống cờ bạc 17/11 nhưng NHẸ HƠN 1 bậc: credit rank 2 (không
// chặn cứng như gambling rank 3), vì vay tiêu dùng là dịch vụ hợp pháp,
// chỉ là không phải sản phẩm mua sắm.
// - Check TRƯỚC product: ad vay hay dùng 'khuyến mãi lãi suất'/'giảm giá'
//   để kéo đăng ký nên check product sẽ cứu nhầm (vụ 18/11).
// - Cụm mạnh thì luôn tính. Từ yếu ('vay', 'trả góp', 'lãi suất',
//   'thẻ tín dụng', 'loan', 'credit', 'lending') chỉ tính khi KHÔNG có
//   CTA mua hàng VÀ KHÔNG có product token — ad sản phẩm 'mua trả góp
//   0%' có CTA mua nên không lọt.
// - 'thẻ tín dụng' trần KHÔNG cho vào cụm mạnh: ad sản phẩm hay nhắc
//   'trả góp qua thẻ tín dụng' như phương thức thanh toán; chỉ cụm
//   'mở thẻ tín dụng' (mở thẻ mới) là mạnh, còn 'thẻ tín dụng' trần
//   là yếu (có CTA mua → không phải credit). 'tín dụng' mạnh dùng
//   lookbehind (?<!thẻ ) để không bắt nhầm 'thẻ tín dụng' trần.
const CREDIT_STRONG_PATTERNS = [
  /vay nhanh|vay online|vay tiền|vay vốn|giải ngân|hạn mức|vay tiêu dùng|vay trả góp|duyệt vay|vay không thế chấp|vay tín chấp|vay thế chấp|khoản vay|vay tiền mặt|vay tiền trong ngày|cho vay|vay tiền nhanh|app vay|vay tiền online|đăng ký vay|hồ sơ vay|mở thẻ tín dụng|(?<!thẻ )tín dụng|vay lãi suất thấp|vay tiền gấp|cần vay tiền/i,
  /payday loan|personal loan|quick loan|online loan|instant loan|cash advance|apply for a loan|loan application|credit limit|low interest loan|borrow money|get a loan|fast cash loan/i,
  /贷款|借钱|借贷|信用贷款|信用卡|利率|额度|放款|网贷/,
];
// Từ yếu: phải khớp NGUYÊN TỪ (containsWholeWord) và chỉ tính khi ad
// không có CTA mua hàng và không có product token — 'trả góp'/'lãi suất'
// có thể là ad sản phẩm thật (mua trả góp, lãi suất 0% khi mua hàng).
const CREDIT_WORDS = ['vay', 'trả góp', 'lãi suất', 'thẻ tín dụng', 'loan', 'credit', 'lending'];
// Tên miền app vay VN + từ đặc hiệu: chỉ check TÊN MIỀN (không check
// đường dẫn — tránh bắt nhầm trang sản phẩm có path chứa từ vay/loan).
const CREDIT_URL_PATTERNS = ['vayvnd', 'tamo', 'oncredit', 'doctordong', 'senmo', 'moneyveo', 'findo', 'robocash', 'cash24', 'vaynhanh', 'moneycat', 'crezu', 'jeff', 'vdong', 'loan', 'payday'];
function hasCreditSign(ad) {
  const text = normalize((ad.text || '') + ' ' + (ad.headline || ''));
  const cta = String(ad.cta || '').toLowerCase().trim();
  const link = String(ad.link || ad.landing_url || '').toLowerCase();
  if (CREDIT_STRONG_PATTERNS.some((re) => re.test(text) || re.test(cta))) return true;
  // Chỉ check TÊN MIỀN (không check đường dẫn): tránh bắt nhầm trang sản
  // phẩm có đường dẫn chứa từ vay/loan.
  const linkDomain = extractDomain(link);
  if (linkDomain && CREDIT_URL_PATTERNS.some((p) => linkDomain.includes(p))) return true;
  const hasShopCta = SHOP_CTAS.some((c) => cta === c || cta.includes(c));
  if (hasShopCta) return false;
  if (PRODUCT_TOKENS.some((t) => text.includes(t))) return false;
  return CREDIT_WORDS.some((w) => containsWholeWord(text, w) || containsWholeWord(cta, w));
}

// ===== PHÁT HIỆN DỊCH VỤ — TẦNG A ĐẶC TẢ WINNING PRODUCT GĐ1 (19/11) =====
// CẤU HÌNH sửa được (không hard-code trong logic): mỗi nhóm có cụm mạnh
// (regex, tính luôn) + từ yếu (từ đơn, chỉ tính khi không có CTA mua hàng
// và không có product token — tránh chặn nhầm hàng vật lý nhắc từ dịch vụ,
// vd ghế massage / máy triệt lông / đồ nội thất căn hộ). Tài chính
// (vay/tín dụng) do hasCreditSign (#49) chặn, không lặp lại ở đây.
// Thứ tự check trong classifyCreativeKind: cờ bạc -> spam -> tín dụng ->
// dịch vụ -> product (dịch vụ hay dùng 'khuyến mãi'/'giảm giá' kéo đăng
// ký nên check product sẽ cứu nhầm, cùng lý do với cờ bạc/tín dụng).
const SERVICE_BLOCKLIST = [
  {
    group: 'fitness',
    strong: [/phòng tập|phòng gym|tập gym|huấn luyện viên|gói tập|tập thử|thẻ tập/i, /personal trainer|fitness center|gym membership|yoga class|pilates studio|workout plan/i],
    weak: ['gym', 'yoga', 'pilates', 'fitness', 'thể hình', 'tập luyện'],
  },
  {
    group: 'real_estate',
    strong: [/bất động sản|đất nền|cho thuê mặt bằng|nhà đất|mua bán nhà|bán đất|cho thuê nhà|shophouse|condotel|mở bán|nhận đặt cọc|bàn giao nhà|dự án/i, /real estate|apartment for sale|property for sale|land for sale|condo for sale/i],
    weak: ['căn hộ', 'chung cư', 'biệt thự'],
  },
  {
    group: 'beauty_service',
    strong: [/thẩm mỹ viện|nha khoa|tiêm filler|gội đầu dưỡng sinh/i, /dental clinic|beauty clinic|aesthetic clinic/i],
    weak: ['spa', 'nail', 'massage', 'cắt tóc', 'gội đầu', 'triệt lông', 'tắm trắng', 'chăm sóc da', 'phun xăm', 'nâng mũi', 'cắt mí'],
  },
  {
    group: 'food_place',
    strong: [/quán ăn|quán nhậu|beer club|karaoke|cơm văn phòng|đặt bàn/i, /book a table/i],
    weak: ['nhà hàng', 'buffet', 'quán cafe', 'quán cà phê', 'trà sữa', 'bún phở', 'restaurant'],
  },
  {
    group: 'travel',
    strong: [/tour du lịch|vé máy bay|combo du lịch|vé tàu|vé xe|đặt phòng/i, /hotel booking|flight ticket|travel tour/i],
    weak: ['tour', 'resort', 'homestay', 'khách sạn', 'du lịch'],
  },
  {
    group: 'education',
    strong: [/khóa học|khoá học|tuyển sinh|luyện thi|khóa đào tạo|học tiếng anh|trung tâm tiếng anh|học phí|đăng ký học|học trực tuyến|học online|lớp học online|đào tạo online/i, /online course|training course|free course|learn english|masterclass|webinar|enroll|certification|academy|coaching/i, /课程|培训课程/],
    weak: ['lớp học', 'học viên', 'ôn thi', 'chứng chỉ', 'bằng cấp', 'giảng viên', 'đào tạo', 'trường học', 'đại học', 'cao đẳng'],
  },
  {
    group: 'jobs_services',
    strong: [/tuyển dụng|việc làm|tìm việc|dọn nhà|giúp việc|vệ sinh công nghiệp|dịch vụ chuyển nhà/i, /hiring|job opening|we are hiring|recruitment|moving service|repair service/i],
    weak: ['vệ sinh', 'sửa chữa', 'thợ sửa', 'chuyển nhà', 'house cleaning'],
  },
  {
    group: 'insurance',
    strong: [/bảo hiểm nhân thọ|bảo hiểm sức khỏe|bảo hiểm xe|mua bảo hiểm/i, /life insurance|health insurance/i],
    weak: ['bảo hiểm'],
  },
];
// Tên miền dịch vụ (chỉ check TÊN MIỀN, không check đường dẫn — tránh bắt
// nhầm trang sản phẩm có path chứa từ dịch vụ).
const SERVICE_URL_PATTERNS = [
  { pattern: 'booking', group: 'travel' }, { pattern: 'agoda', group: 'travel' },
  { pattern: 'traveloka', group: 'travel' }, { pattern: 'batdongsan', group: 'real_estate' },
  { pattern: 'alonhadat', group: 'real_estate' }, { pattern: 'topcv', group: 'jobs_services' },
  { pattern: 'vietnamworks', group: 'jobs_services' }, { pattern: 'careerbuilder', group: 'jobs_services' },
  { pattern: 'timviec', group: 'jobs_services' },
];
// Trả null (không phải dịch vụ) hoặc {group, keyword, field} để ghi log lý
// do loại (§4.1: khớp từ nào, ở trường nào). field: 'text' | 'page_name' | 'domain'.
function hasServiceSign(ad) {
  const text = normalize((ad.text || '') + ' ' + (ad.headline || ''));
  const cta = String(ad.cta || '').toLowerCase().trim();
  const page = normalize(ad.page_name || '');
  const link = String(ad.link || ad.landing_url || '').toLowerCase();
  // 1. Cụm mạnh: text/headline/CTA trước, rồi tên Page.
  for (const g of SERVICE_BLOCKLIST) {
    for (const re of g.strong) {
      let m = text.match(re);
      if (m) return { group: g.group, keyword: m[0], field: 'text' };
      m = cta.match(re);
      if (m) return { group: g.group, keyword: m[0], field: 'text' };
      m = page.match(re);
      if (m) return { group: g.group, keyword: m[0], field: 'page_name' };
    }
  }
  // 2. Tên miền dịch vụ.
  const linkDomain = extractDomain(link);
  if (linkDomain) {
    for (const u of SERVICE_URL_PATTERNS) {
      if (linkDomain.includes(u.pattern)) return { group: u.group, keyword: u.pattern, field: 'domain' };
    }
  }
  // 3. Từ yếu: chỉ khi KHÔNG có CTA mua hàng VÀ KHÔNG có product token
  // (cùng guard với hasCreditSign — vd ghế massage / máy triệt lông có
  // 'mua ngay' hoặc 'giá' thì không bị chặn nhầm).
  const hasShopCta = SHOP_CTAS.some((c) => cta === c || cta.includes(c));
  if (hasShopCta) return null;
  if (PRODUCT_TOKENS.some((t) => text.includes(t))) return null;
  for (const g of SERVICE_BLOCKLIST) {
    for (const w of g.weak) {
      if (containsWholeWord(text, w) || containsWholeWord(cta, w)) return { group: g.group, keyword: w, field: 'text' };
      if (containsWholeWord(page, w)) return { group: g.group, keyword: w, field: 'page_name' };
    }
  }
  return null;
}

function classifyCreativeKind(ad, funnel) {
  const fullText = normalize((ad.text || '') + ' ' + (ad.headline || ''));
  const cta = String(ad.cta || '').toLowerCase().trim();
  const hasDomain = Boolean(extractDomain(ad.link));
  const hasShopCta = SHOP_CTAS.some((c) => cta === c || cta.includes(c));
  const hasProductToken = PRODUCT_TOKENS.some((t) => fullText.includes(t));
  // Cờ bạc / spam / tín dụng / dịch vụ: check TRƯỚC product (xem ghi chú ở hasGamblingSign/isSpamCreative/hasCreditSign/hasServiceSign). Rank 3/4 bị searchApi chặn cứng; credit/service rank 2 (cùng tầng giải trí).
  if (hasGamblingSign(ad)) return 'gambling';
  if (isSpamCreative(ad)) return 'spam';
  if (hasCreditSign(ad)) return 'credit';
  if (hasServiceSign(ad)) return 'service';
  if (detectShortDramaEntertainment(ad, funnel)) return 'entertainment';
  if (hasShopCta || funnel === 'ECOM' || funnel === 'DROPSHIP' || (hasDomain && hasProductToken)) {
    return 'product';
  }
  // Page truyen/phim hoac dau hieu phim/truyen (VI/EN/ZH) -> entertainment.
  // Dat SAU check product: ad ban hang (CTA mua / funnel ECOM) van la product.
  if (isStoryOrMoviePage(ad.page_name) || hasMovieSign(fullText)) return 'entertainment';
  const hasEntertainmentCta = ENTERTAINMENT_CTAS.some((c) => cta.includes(c));
  const hasEntertainmentText = ENTERTAINMENT_TOKENS.some((t) => fullText.includes(t))
    || AI_CONTENT_TOKENS.some((t) => fullText.includes(t));
  if (hasEntertainmentCta || hasEntertainmentText) return 'entertainment';
  return 'other';
}


// ===== ƯU TIÊN PRESET: SẢN PHẨM LÊN TRƯỚC, GIẢI TRÍ XUỐNG SAU =====
// preset_priority: 0 = ngành sản phẩm ưu tiên (gia dụng, đồ chơi, thực
// phẩm chức năng, thời trang, đồ dùng cá nhân, đồ trang trí, hạt
// giống/cây giống), 1 = trung lập, 2 = giải trí/cá cược (game, phim,
// truyện, chương trình truyền hình...). Chỉ dùng để XẾP HẠNG trong 3
// preset (new_ads, ready_to_scale, weekly_winner), không lọc bỏ ad.
// Ngành quyết định trước; ad thuần giải trí nhưng không khớp ngành nào
// (industry 'other') mà creative_kind là entertainment cũng xuống 2.
const PRESET_PRIORITY_INDUSTRIES = new Set(['beauty_health', 'fashion', 'home_living', 'food_beverage', 'toys', 'plants']);
const PRESET_DEPRIORITIZED_INDUSTRIES = new Set(['entertainment', 'gambling']);

function presetPriority(industry, creativeKind) {
  // Cờ bạc / spam (17/11) + tín dụng (18/11) + dịch vụ (19/11): luôn xếp
  // sau cùng, kể cả khi industry bị gán nhầm thành ngành sản phẩm
  // (vd ad cờ bạc gán 'fashion').
  if (creativeKind === 'gambling' || creativeKind === 'spam' || creativeKind === 'credit' || creativeKind === 'service') return 2;
  if (creativeKind === 'entertainment') return 2;
  if (PRESET_PRIORITY_INDUSTRIES.has(industry)) return 0;
  if (PRESET_DEPRIORITIZED_INDUSTRIES.has(industry)) return 2;
  if (creativeKind === 'entertainment') return 2;
  return 1;
}

function detectFunnel(ad) {
  const text = (ad.text || '').toLowerCase();
  const link = (ad.link || '').toLowerCase();

  if (text.includes('free') || text.includes('ebook') || text.includes('training') || link.includes('lead') || link.includes('form')) return 'LEADGEN';
  if (text.includes('shipping') || text.includes('cod') || text.includes('50% off')) return 'DROPSHIP';
  if (ad.cta === 'Shop Now' || link.includes('product') || link.includes('cart')) return 'ECOM';
  return 'UNKNOWN';
}

/**
 * 🎯 ƯỚC TÍNH CHI PHÍ (SPEND) VÀ SỐ LƯỢT TIẾP CẬN (REACH)
 * Áp dụng mô hình toán học Ads Spy tối ưu
 */
// Trần ước tính chi tiêu (2026-11-04, chống số phi lý):
// - D (bản sao) tối đa 30: vượt quá là re-upload theo thời gian, không
//   phải hàng chục nghìn bản sao chạy đồng thời cùng đốt ngân sách.
// - T (số ngày) tối đa 365: quá 1 năm thì start_date/first_seen đã cũ,
//   không còn là chi tiêu liên tục.
// - Trần tuyệt đối theo quy mô Page: min(500k, max(5k, 1k × số ad của Page)).
//   Page chỉ có vài ad không thể có 1 ad đốt hàng trăm nghìn đô.
// - Tuổi dùng số ngày THỰC (phân số, tối thiểu 0,05 ngày ≈ 1,2 giờ) thay vì
//   làm tròn lên 1: các ad mới lên trong cùng 1 ngày không còn ra cùng
//   một bộ ba $35 / 1,7k / 1 bản sao.
// - Đa dạng hóa (2026-11-11): mô hình gốc chỉ dùng vài đầu vào rời rạc
//   (tier bBase 3 mức, mInd 4 mức, CPM theo nước) nên nhiều ad khác nhau
//   vẫn ra cùng 1 con số spend/reach. Nhân thêm hệ số nhỏ (tối đa +25%,
//   thường +3-8%) từ 3 tín hiệu liên tục có sẵn theo từng ad: quy mô Page
//   (số ad của page), độ đông của keyword (số ad cùng keyword), độ bền
//   (seen_count). Page like KHÔNG có trong dữ liệu crawl (Library list
//   không trả trường này) nên dùng page_ads_count làm tín hiệu quy mô Page.
// - 17/11: ad mới (1 ngày, 1 bản sao) vẫn trùng vì mọi đầu vào ≈ 1.
//   Thêm (a) hệ số ngôn ngữ mLang (detect từ text, VN 1.0 / EN 1.15 /
//   ZH 1.10 / TH 1.05) để ad khác ngôn ngữ ra spend khác nhau, và
//   (b) domain_ads_count vào diversify (domain nhiều ad = quy mô lớn
//   hơn); chặn diversify ở 1.30. Page like vẫn KHÔNG có (xem trên).
// Các hằng số điều chỉnh được tại SPEND_MODEL_CAPS. Công thức gốc
// (D × T × bBase × mInd × fT) và các tier giữ nguyên.
const SPEND_MODEL_CAPS = {
  maxCopies: 30,
  maxDays: 365,
  minAgeDays: 0.05,
  spendFloorUsd: 1,
  absoluteMaxUsd: 500000,
  perPageAdCapUsd: 1000,
  minPageCapUsd: 5000,
};

// ===== NGÔN NGỮ CỦA AD (17/11) =====
// Detect ngôn ngữ từ text/headline (không cần crawler đổi gì) để làm
// hệ số spend: ad tiếng Anh/Trung nhắm tệp hẹp hơn, CPM cao hơn ad
// tiếng Việt đại chúng. Thứ tự: CJK -> tiếng Trung; Thai -> tiếng Thái;
// dấu tiếng Việt hoặc từ Việt -> tiếng Việt; chữ Latin -> tiếng Anh;
// còn lại (toàn emoji, chữ lạ, rỗng) -> 'other'.
const LANGUAGE_SPEND_MULT = { vn: 1.0, en: 1.15, zh: 1.1, th: 1.05, km: 1.0, lo: 1.0, id: 1.0, other: 1.0 };
const VN_DIACRITICS_RE = /[àáạảãâầấậẩẫăằắặẳẵđèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựỳýỵỷỹ]/i;
const VN_PHRASES = ['mua ngay', 'đặt hàng', 'khuyến mãi', 'giảm giá', 'freeship', 'giao hàng', 'miễn phí vận chuyển', 'chính hãng', 'bảo hành', 'thời trang', 'làm đẹp', 'sức khỏe', 'cà phê', 'trà sữa', 'quần áo', 'nội thất', 'gia dụng', 'sản phẩm', 'cửa hàng', 'giá chỉ', 'chỉ còn', 'mua 1 tặng'];
function detectAdLanguage(ad) {
  const text = String((ad.text || '') + ' ' + (ad.headline || '')).trim();
  if (!text) return 'other';
  if (/[\u4E00-\u9FFF]/.test(text)) return 'zh';
  if (/[\u1780-\u17FF]/.test(text)) return 'km';
  if (/[\u0E80-\u0EFF]/.test(text)) return 'lo';
  if (/[\u0E00-\u0E7F]/.test(text)) return 'th';
  if (VN_DIACRITICS_RE.test(text)) return 'vn';
  const lower = text.toLowerCase();
  if (VN_PHRASES.some((p) => lower.includes(p))) return 'vn';
  if (isIndonesianText(stripDiacritics(lower))) return 'id';
  if (/[a-z]/.test(lower)) return 'en';
  return 'other';
}

function estimateSpendAndReach(ad, durationDays = 1, duplicatesCount = 1, pageAdsCount = 1, keywordDupCount = 1, domainAdsCount = 0, adLanguage = null) {
  const T = Math.min(SPEND_MODEL_CAPS.maxDays, Math.max(SPEND_MODEL_CAPS.minAgeDays, durationDays));
  const D = Math.min(SPEND_MODEL_CAPS.maxCopies, Math.max(1, Math.round(duplicatesCount || ad.seen_count || 1)));

  // 1. Xác định CPM theo khu vực Địa lý
  const countries = Array.isArray(ad.country_mentions) && ad.country_mentions.length > 0
    ? ad.country_mentions
    : [ad.last_country || 'US'];

  const geoCpmMap = {
    US: 18.0, CA: 16.0,
    UK: 10.0, DE: 9.5, FR: 9.0, SG: 11.0, EU: 9.0,
    RO: 5.0, BR: 4.5, MX: 4.0, TH: 3.5,
    VN: 2.0, PH: 1.8, ID: 1.5, KH: 1.8, LA: 1.5
  };

  let sumCpm = 0;
  countries.forEach(c => {
    sumCpm += geoCpmMap[c?.toUpperCase()] || 8.0;
  });
  const cpm = sumCpm / countries.length;

  // 2. Định nghĩa Hệ số Ngành hàng
  const fullText = normalize((ad.text || '') + ' ' + (ad.headline || ''));
  let mInd = 1.0;
  if (fullText.match(/mỹ phẩm|skincare|trị mụn|kem|serum|dược|thuốc|vitamin|beauty|health/i)) {
    mInd = 1.2;
  } else if (fullText.match(/thời trang|quần áo|giày|túi|đồng hồ|fashion|wear/i)) {
    mInd = 0.9;
  } else if (fullText.match(/bất động sản|tài chính|đầu tư|crypto|forex|bank/i)) {
    mInd = 2.0;
  }

  // 3. Phân tầng Ngân sách Cơ sở (Tier Dynamic Allocation)
  const TIERS = [1.5, 8.0, 35.0]; // duy trì/nuôi page, Standard, Scale
  let bBase = 35.0;
  if (T > 30 && D <= 2) {
    bBase = 1.5;
  } else if (T > 10 && D <= 3) {
    bBase = 8.0;
  }

  // 2b. Hệ số ngôn ngữ (17/11): ad tiếng Anh/Trung nhắm tệp hẹp hơn,
  // CPM cao hơn ad tiếng Việt đại chúng. Ngôn ngữ detect từ text (xem
  // detectAdLanguage); không có thì mặc định 'vn' (1.0).
  const lang = adLanguage || detectAdLanguage(ad);
  const mLang = LANGUAGE_SPEND_MULT[lang] || 1.0;

  const fT = 1.0 + 0.12 * Math.log(T);

  // 3b. Hệ số đa dạng hóa (xem ghi chú ở SPEND_MODEL_CAPS): phá vỡ các cặp
  // spend/reach trùng nhau mà không đổi thứ hạng lớn hay tier. Mỗi thừa số
  // dùng log1p nên tăng chậm theo tín hiệu. 17/11: thêm domain_ads_count
  // (domain nhiều ad = quy mô lớn hơn) và tăng nhẹ hệ số page/keyword để
  // spend phân biệt rõ hơn; tích tối đa chặn ở 1.30.
  const diversify = Math.min(1.30,
    (1 + 0.025 * Math.log1p(Math.max(0, pageAdsCount || 0))) *
    (1 + 0.025 * Math.log1p(Math.max(0, keywordDupCount || 0))) *
    (1 + 0.012 * Math.log1p(Math.max(0, ad.seen_count || 0))) *
    (1 + 0.02 * Math.log1p(Math.max(0, domainAdsCount || 0))));

  // 4. Tính toán Ngân sách Chi tiêu — trả về KHOẢNG (min–max) thay vì 1 số điểm.
  // Khoảng phản ánh độ bất định lớn nhất của mô hình: việc xếp tier (bBase).
  // min = tier dưới, max = tier trên; ở tier biên thì nhân 0.5 / 1.5.
  const spendFor = (b) => Math.max(D * T * b * mInd * fT * mLang * diversify, SPEND_MODEL_CAPS.spendFloorUsd); // Tối thiểu $1 tuyệt đối
  let estimatedSpend = spendFor(bBase);
  const tierIdx = TIERS.indexOf(bBase);
  const bLow = tierIdx > 0 ? TIERS[tierIdx - 1] : bBase * 0.5;
  const bHigh = tierIdx < TIERS.length - 1 ? TIERS[tierIdx + 1] : bBase * 1.5;
  let spendMin = Math.min(estimatedSpend, spendFor(bLow));
  let spendMax = Math.max(estimatedSpend, spendFor(bHigh));

  // Trần theo quy mô Page (áp TRƯỚC khi suy reach, để reach cũng bị chặn theo).
  const pageCap = Math.min(
    SPEND_MODEL_CAPS.absoluteMaxUsd,
    Math.max(SPEND_MODEL_CAPS.minPageCapUsd, SPEND_MODEL_CAPS.perPageAdCapUsd * Math.max(1, pageAdsCount || 1))
  );
  const spendCapped = spendMax > pageCap;
  if (spendCapped) {
    estimatedSpend = Math.min(estimatedSpend, pageCap);
    spendMin = Math.min(spendMin, pageCap);
    spendMax = Math.min(spendMax, pageCap);
  }

  // 5. Tính toán Số lượt tiếp cận (kéo theo khoảng của spend)
  const frequency = 1.15;
  const reachFor = (s) => Math.round((s / (cpm * frequency)) * 1000);
  const estimatedReach = reachFor(estimatedSpend);

  let spendLevel = 'LOW';
  if (estimatedSpend >= 1000) spendLevel = 'VERY HIGH';
  else if (estimatedSpend >= 300) spendLevel = 'HIGH';
  else if (estimatedSpend >= 50) spendLevel = 'MEDIUM';

  return {
    estimated_spend_usd: Number(estimatedSpend.toFixed(1)),
    estimated_spend_min_usd: Number(spendMin.toFixed(1)),
    estimated_spend_max_usd: Number(spendMax.toFixed(1)),
    estimated_reach: estimatedReach,
    estimated_reach_min: reachFor(spendMin),
    estimated_reach_max: reachFor(spendMax),
    estimated_spend: spendLevel,
    estimated_spend_source: 'model',
    estimated_spend_capped: spendCapped,
    cpm_used: cpm,
    spend_diversify: Number(diversify.toFixed(3)),
    spend_lang_mult: mLang,
    ad_language: lang
  };
}

function summarizeDetailHistory(ad) {
  const history = Array.isArray(ad.detail_history) ? ad.detail_history : [];
  const latest = history[history.length - 1] || {};
  const firstSeen = ad.first_seen || Date.now();
  const totalDays = Math.max(1, ((Date.now() - firstSeen) / (1000 * 3600 * 24)));

  return {
    ad_lifecycle_days: Number(totalDays.toFixed(2)),
    text_change_count: ad.text_change_count || history.filter(item => item.text && item.text !== latest.text).length,
    headline_change_count: ad.headline_change_count || history.filter(item => item.headline && item.headline !== latest.headline).length,
    domain_change_count: ad.domain_change_count || (Array.isArray(ad.domain_history) ? ad.domain_history.length - 1 : 0),
    cta_change_count: ad.cta_change_count || (Array.isArray(ad.cta_history) ? ad.cta_history.length - 1 : 0),
    creative_change_count: ad.creative_change_count || (Array.isArray(ad.media_change_history) ? ad.media_change_history.length : 0),
    keyword_count: Array.isArray(ad.keyword_mentions) ? ad.keyword_mentions.length : 0,
    country_count: Array.isArray(ad.country_mentions) ? ad.country_mentions.length : 0,
    unique_keywords: Array.isArray(ad.keyword_mentions) ? [...new Set(ad.keyword_mentions)].length : 0,
    unique_countries: Array.isArray(ad.country_mentions) ? [...new Set(ad.country_mentions)].length : 0,
    detail_history_length: history.length,
    longest_creative_streak_days: history.length > 0 ? Math.max(1, history.length) : 1,
    latest_detail_country: latest.country || ad.last_country || 'ALL'
  };
}

// Hash 64-bit (2 x 32-bit: FNV-1a + djb2) cho text: key cố định ~13 ký tự
// thay vì giữ nguyên cả đoạn text trong textMap. Hàng triệu text unique mà
// giữ nguyên string làm key = hàng GB RAM -> tràn. Va chạm 64-bit với vài
// triệu text là không đáng kể (~1e-6); text va chạm chỉ làm D lệch nhẹ cho
// đúng text đó, không ảnh hưởng số liệu khác.
function hashTextKey(s) {
  let h1 = 0x811c9dc5, h2 = 5381;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = ((h2 << 5) + h2 + c) | 0;
  }
  return (h1 >>> 0).toString(36) + ':' + (h2 >>> 0).toString(36);
}


// ===== GOM NHÓM DUPLICATE (1 AD GỐC / NHÓM) =====
// Nhóm = cùng page_name (chữ thường) + cùng normalized_text. Text rỗng
// KHÔNG gom (mỗi ad là nhóm riêng) — cùng quy tắc duplicates_count.
// Khóa nhóm dùng chung hash 64-bit với textMap để không giữ text dài
// trong RAM. Ad đại diện = ad CÓ ẢNH THẬT (.jpg trên R2) chạy sớm nhất
// (start_date, rồi first_seen); nếu không ad nào trong nhóm có ảnh thật
// thì ad chạy sớm nhất. Hòa thì ad_archive_id nhỏ hơn thắng để quyết
// định deterministic dù thứ tự cursor đổi. Crawler không lưu page_id nên
// dùng page_name làm khóa page (khớp với pageMap hiện có).
// Text quá ngắn/chung chung (chỉ emoji, "sale", "shop now", ...) không
// đủ định danh 1 creative: đếm trùng toàn cục theo text đó phình D lên
// hàng chục nghìn (vd 45240 ad cùng 1 text chung -> spend nổ theo D*T).
// Coi như không có text để đếm/gom nhóm: duplicates rơi về
// collation_count/seen_count. Ngưỡng 8 ký tự chữ/số (đã ghi nhận).
function identifiableTextLength(text) {
  return String(text || '').replace(/[^\p{L}\p{N}]/gu, '').length;
}
function isGenericCreativeText(text) {
  return identifiableTextLength(text) < 8;
}

function groupKeyFor(pageName, text) {
  if (!text || isGenericCreativeText(text)) return null;
  // Nhóm theo text CHUẨN (strip URL/SĐT + 300 ký tự đầu): cùng creative
  // khác nhau mỗi chi tiết cuối (địa chỉ/SĐT/link showroom) chung 1
  // nhóm. Text chỉ còn URL sau khi strip -> canonical rỗng -> không gom.
  const canonical = canonicalGroupText(text);
  if (!canonical || isGenericCreativeText(canonical)) return null;
  return hashTextKey(String(pageName || '').toLowerCase().trim() + '\n' + canonical);
}

function resolveGroupArchiveId(ad) {
  const rawId = ad.ad_archive_id || ad.ad_id || ad.id || null;
  return rawId ? String(rawId) : null;
}

function groupStartMsOf(ad) {
  const ms = (ad.start_date ? ad.start_date * 1000 : ad.first_seen) || 0;
  return ms > 0 ? ms : Number.MAX_SAFE_INTEGER;
}

// Ảnh thật trên R2 = thumbnail_r2 là URL .jpg (bền vững). URL video tạm
// (.mp4, token oe hết hạn sau vài giờ) KHÔNG tính là ảnh thật.
function hasRealThumbnail(ad) {
  const t = ad && ad.thumbnail_r2;
  return typeof t === 'string' && /\.jpg$/i.test(t);
}

// Cộng dồn 1 ad vào groupMap: { [key]: { repId, repStart, repHasThumb, size } }.
function accumulateGroupMap(groupMap, ad, text) {
  const key = groupKeyFor(ad.page_name, text);
  if (!key) return null;
  const id = resolveGroupArchiveId(ad);
  const startMs = groupStartMsOf(ad);
  const hasThumb = hasRealThumbnail(ad);
  const entry = groupMap[key] || (groupMap[key] = { repId: null, repStart: Number.MAX_SAFE_INTEGER, repHasThumb: false, size: 0 });
  entry.size += 1;
  if (id) {
    // Ưu tiên đại diện CÓ ảnh thật: ad có .jpg thắng ad không có ảnh
    // (kể cả khi chạy muộn hơn); trong cùng nhóm có/không ảnh thì ad
    // chạy sớm nhất thắng (hòa thì id nhỏ hơn thắng).
    const takeOver = !entry.repId
      || (hasThumb && !entry.repHasThumb)
      || (hasThumb === entry.repHasThumb && (startMs < entry.repStart || (startMs === entry.repStart && (entry.repId === null || String(id) < String(entry.repId)))));
    if (takeOver) {
      entry.repId = id;
      entry.repStart = startMs;
      entry.repHasThumb = hasThumb;
    }
  }
  return key;
}

// Thông tin nhóm cho 1 ad ở pass 2 (đọc từ groupMap toàn cục của pass 1).
// Nhóm không có ID nào (repId null) hoặc ad thiếu ID: coi là đại diện để
// không ad nào bị ẩn khỏi list chỉ vì thiếu ID (doc thiếu ID vốn đã bị
// bỏ qua ở bước ghi, nhưng pass 2 vẫn cần cờ an toàn).
function selectGroupInfo(groupMap, ad, text, archiveId) {
  const key = groupKeyFor(ad.page_name, text);
  if (!key) return { key: null, size: 1, isRep: true };
  const entry = groupMap && groupMap[key];
  if (!entry) return { key, size: 1, isRep: true };
  const isRep = !entry.repId || !archiveId || String(entry.repId) === String(archiveId);
  return { key, size: entry.size || 1, isRep };
}

function logMemory(tag) {
  const m = process.memoryUsage();
  console.log(`${tag} — RSS ${(m.rss / 1048576).toFixed(0)}MB, heap ${(m.heapUsed / 1048576).toFixed(0)}MB`);
}

// Cộng dồn 1 ad vào các map đếm toàn cục (dùng chung cho pass 1 và fallback)
function countIntoMaps(maps, ad) {
  const text = ad.normalized_text || normalize(ad.text || '');
  const domain = extractDomain(ad.link);
  const pageName = ad.page_name || 'unknown';

  maps.pageMap[pageName] = (maps.pageMap[pageName] || 0) + 1;
  if (text && !isGenericCreativeText(text)) {
    // Cùng khóa canonical với groupKeyFor: duplicates_count phải khớp
    // kích thước nhóm (URL/SĐT cuối text không phải creative khác).
    const k = hashTextKey(canonicalGroupText(text));
    if (maps.textMap[k] === undefined) maps.textKeys = (maps.textKeys || 0) + 1;
    maps.textMap[k] = (maps.textMap[k] || 0) + 1; // text rỗng không đếm (tránh phình D)
  }
  if (domain) maps.domainMap[domain] = (maps.domainMap[domain] || 0) + 1;
  // Đếm độ đông của keyword: mỗi keyword trong keyword_mentions (crawler
  // ghi lại từ khóa nào tìm thấy ad) đếm +1 — dùng cho hệ số đa dạng hóa
  // spend/reach (keyword càng đông ad thì ad càng nhích nhẹ).
  if (Array.isArray(ad.keyword_mentions)) {
    for (const kw of ad.keyword_mentions) {
      if (typeof kw === 'string' && kw) maps.keywordMap[kw] = (maps.keywordMap[kw] || 0) + 1;
    }
  }
  // Nhóm duplicate cho dedupe: pass 1 xây groupMap toàn cục, pass 2 chỉ
  // đọc (xem accumulateGroupMap). Text rỗng -> null, không gom.
  if (maps.groupMap) accumulateGroupMap(maps.groupMap, ad, text);
}

function emptyMaps() {
  return { pageMap: {}, textMap: {}, domainMap: {}, keywordMap: {}, textKeys: 0, groupMap: {} };
}

// ===== NGƯỠNG PRESET (MINEA-STYLE) — phải khớp FILTER_DEFAULTS trong searchApi.js =====
// Cờ filter_signals.is_* được tính sẵn ở đây để API chỉ lọc theo 1 field
// boolean có index (đếm/lọc nhanh), thay vì chạy $or + nhiều range mỗi request.
// Đổi ngưỡng ở đây thì đổi cả bên searchApi.js cho khớp.
const PRESET_THRESHOLDS = {
  new_max_days: 5,
  scale_min_days: 3,
  scale_max_days: 7,
  scale_min_duplicates: 2,
  winner_min_days: 7,
  winner_min_duplicates: 2,
  winner_min_score: 12,
  winner_min_trending: 5,
  winner_max_seen_age_days: 14,
  winner_max_days: 14, // 0 = không giới hạn trên; 14 = nới từ 9 (cửa sổ 7-14 ngày, khớp FILTER_DEFAULTS searchApi.js); FE hiện vẫn ép 9 nên cần đổi FE để có hiệu lực trên web
};

// ===== CORE ANALYZE PROCESS =====
// opts (18/12/2026, preset stale): { now, anchorMs } để test xác định
// và FULL truyền anchor tính từ raw dataset trước khi flag. presetNow =
// anchor khi dữ liệu stale >48h, ngược lại now (hành vi cũ). Mọi đại
// lượng tuổi/recent nuôi score/trending/scaling + cờ preset tính theo
// presetNow để cohort đóng băng tại anchor, không tự rỗng khi FULL
// chạy lại lúc bot đã dừng. Riêng is_active/is_recently_seen/
// recent_minutes giữ now THẬT: không giả danh "Đang chạy" khi stale.
function analyzeAllAdsGlobally(ads, globalMaps, opts) {
  const now = (opts && typeof opts.now === 'number') ? opts.now : Date.now();
  const anchorInfo = resolvePresetAnchor(opts && opts.anchorMs, now);
  const presetNow = anchorInfo.presetNowMs;
  // Có globalMaps (từ pass 1) thì dùng luôn — số liệu đúng toàn cục kể cả khi
  // xử lý theo batch. Không có thì tự đếm trong batch (hành vi cũ).
  const maps = globalMaps || emptyMaps();
  if (!globalMaps) {
    for (const ad of ads) countIntoMaps(maps, ad);
  }
  const { pageMap, textMap, domainMap, keywordMap = {} } = maps;
  const groupMap = maps.groupMap || {};

  return ads.map(ad => {
    const text = ad.normalized_text || normalize(ad.text || '');
    const domain = extractDomain(ad.link);
    // Chuẩn hóa ID: crawler có thể lưu ad_id/id thay vì ad_archive_id
    const _rawArchiveId = ad.ad_archive_id || ad.ad_id || ad.id || null;
    const archiveId = _rawArchiveId ? String(_rawArchiveId) : null; // ép String: doc cũ có ID dạng số, unique index vẫn cho lọt 2 doc cùng ID khác kiểu
    const detailSummary = summarizeDetailHistory(ad);

    const startDateMs = (ad.start_date ? ad.start_date * 1000 : ad.first_seen) || presetNow;
    const durationDays = Math.max(1, (presetNow - startDateMs) / (1000 * 3600 * 24));
    // Tuổi thực (phân số) chỉ dùng cho ước tính spend: ad mới lên vài giờ
    // không bị làm tròn thành 1 ngày như durationDays (dùng cho score/preset).
    const ageDaysRaw = (presetNow - startDateMs) / (1000 * 3600 * 24);
    // Duplicates: ưu tiên collation_count của Meta (nhóm creative do Meta gom),
    // fallback về đếm trùng text tuyệt đối, rồi seen_count.
    // GIẢ ĐỊNH: collation_count là kích thước nhóm TÍNH CẢ ad này.
    // Nếu crawler của bạn đếm collation_count chỉ tính sibling (không tính chính nó)
    // thì đổi thành (ad.collation_count + 1).
    const dupFromText = text && !isGenericCreativeText(text) ? (textMap[hashTextKey(canonicalGroupText(text))] || 0) : 0;
    const duplicatesCount = Math.max(1, Math.round(ad.collation_count || dupFromText || ad.seen_count || 1));
    // Gom nhóm duplicate (page + text): ad đại diện = ad chạy sớm nhất.
    // groupMap xây ở pass 1; thiếu entry (doc mới ngoài pass 1) thì coi
    // là nhóm riêng để không ẩn nhầm.
    const groupInfo = selectGroupInfo(groupMap, ad, text, archiveId);

    // Độ đông của keyword: số ad cùng từ khóa đông nhất mà ad này từng được
    // tìm thấy (keyword_mentions do crawler ghi). Không có keyword -> 1.
    const keywordDupCount = Math.max(1, ...((Array.isArray(ad.keyword_mentions) ? ad.keyword_mentions : []).map((k) => keywordMap[k] || 1)));
    // Tính page/domain/language TRƯỚC khi gọi spend (17/11): spend dùng
    // domain_ads_count + ngôn ngữ để phân biệt ad.
    const pageAds = pageMap[ad.page_name] || 0;
    const domainAds = domainMap[domain] || 0;
    const adLanguage = detectAdLanguage(ad);
    const spendReachData = estimateSpendAndReach(ad, ageDaysRaw, duplicatesCount, pageAds, keywordDupCount, domainAds, adLanguage);

    let score = 0;
    const clones = duplicatesCount; // nhất quán với D dùng trong mô hình spend

    if (durationDays > 3) score += 2;
    if (durationDays > 7) score += 4;
    if (durationDays > 14) score += 6;
    if (durationDays > 30) score += 8;
    if (pageAds > 5) score += 2;
    if (pageAds > 10) score += 4;
    if (clones > 3) score += 3;
    if (clones > 5) score += 5;
    if (domainAds > 5) score += 2;

    if (ad.platforms?.length > 1) score += 2;
    if (ad.videos?.length > 0) score += 3;
    if (ad.cta === 'Shop Now') score += 2;
    if (ad.cta === 'Learn more') score += 1;

    const delta = calcDelta(ad.growth_history);
    const smooth = calcSmoothDelta(ad.growth_history);
    const burst = calcBurst(ad.growth_history);
    const fallback = calcGrowthFallback(ad, presetNow);

    let scalingScore = 0;
    if (delta >= 1) scalingScore += 2;
    if (delta >= 2) scalingScore += 4;
    if (delta >= 3) scalingScore += 6;
    if (smooth >= 1) scalingScore += 3;
    if (smooth >= 2) scalingScore += 5;
    if (burst >= 2) scalingScore += 4;
    if (burst >= 4) scalingScore += 7;
    if (burst >= 6) scalingScore += 10;
    if (fallback > 1) scalingScore += 2;
    if (fallback > 3) scalingScore += 4;
    if (ad.seen_count > 3) scalingScore += 2;
    if (ad.seen_count > 6) scalingScore += 4;

    // recentMinutes THẬT (now) cho is_active/is_recently_seen bên dưới;
    // điểm scaling dùng recent tại presetNow để không mất bonus recent
    // chỉ vì FULL chạy lại sau khi dữ liệu đã dừng.
    const recentMinutes = (now - (ad.last_seen || now)) / (1000 * 60);
    const presetRecentMinutes = (presetNow - (ad.last_seen || presetNow)) / (1000 * 60);
    if (presetRecentMinutes < 60) scalingScore += 3;
    if (presetRecentMinutes < 15) scalingScore += 5;

    let trendingScore = 0;
    if (burst > 2) trendingScore += 5;
    if (burst > 4) trendingScore += 10;
    if (delta > 1) trendingScore += 5;
    if (spendReachData.estimated_spend_usd > 200 && durationDays <= 7) trendingScore += 8;

    const spendWeight = Math.min(25, (spendReachData.estimated_spend_usd / 100) * 2);
    const reachWeight = Math.min(15, Math.log10(spendReachData.estimated_reach + 1) * 3);

    score = scalingScore * 1.2 + score + spendWeight + reachWeight + trendingScore * 0.5 + (detailSummary.detail_history_length * 0.5);
    score = Number(score.toFixed(1));

    // Số ngày ad THỰC CHẠY (last_seen - start_date), khác với TUỔI
    // (now - start_date): ad lên 8 ngày trước nhưng dừng sau 4 ngày thì
    // chỉ chạy 4 ngày, không phải winner 7-9 ngày. Trước đây analyzer
    // KHÔNG ghi duration_days (chỉ spread từ doc nguồn / tồn đọng từ
    // bản cũ) nên số UI hiển thị ("X ngày chạy") lệch với cờ preset
    // tính bằng tuổi — ad 4-5 ngày lọt vào Weekly Winner (retest
    // 07/11). Từ bản này analyzer ghi duration_days = số ngày chạy,
    // cờ winner/scale dùng số ngày chạy, cờ new vẫn dùng TUỔI (ad mới
    // lên). last_seen thiếu/lệch thì fallback về tuổi.
    const lastSeenMs = ad.last_seen || 0;
    const runDaysRaw = lastSeenMs > startDateMs ? (lastSeenMs - startDateMs) / (1000 * 3600 * 24) : durationDays;
    const runDaysRounded = Math.max(1, Math.round(runDaysRaw));
    // Điểm scaling HIỆN TẠI (đã chặn ad chạy > 35 ngày): dùng cho field
    // scaling_score/scaling_level lưu trữ. Tổng score ở trên vẫn dùng
    // scalingScore gốc.
    const scalingScoreCurrent = cappedScalingScore(scalingScore, runDaysRounded);
    // Cờ preset tính sẵn (xem PRESET_THRESHOLDS): API lọc theo 1 field
    // boolean có index thay vì $or + nhiều range → đếm/lọc nhanh.
    const durationRounded = Math.round(durationDays);
    // Recency winner tại presetNow: last_seen >= presetNow - 14 ngày
    // (tương đương presetRecentMinutes <= 14*24*60; last_seen thiếu thì
    // presetRecentMinutes=0 như hành vi cũ recentMinutes với fallback now).
    const seenWithinWeek = presetRecentMinutes <= PRESET_THRESHOLDS.winner_max_seen_age_days * 24 * 60;
    const isNewAd = durationRounded <= PRESET_THRESHOLDS.new_max_days;
    const isReadyToScale = runDaysRounded >= PRESET_THRESHOLDS.scale_min_days
      && runDaysRounded <= PRESET_THRESHOLDS.scale_max_days
      && duplicatesCount >= PRESET_THRESHOLDS.scale_min_duplicates
      && hasRealThumbnail(ad);
    const isWeeklyWinner = runDaysRounded >= PRESET_THRESHOLDS.winner_min_days
      && (PRESET_THRESHOLDS.winner_max_days <= 0 || runDaysRounded <= PRESET_THRESHOLDS.winner_max_days)
      && duplicatesCount >= PRESET_THRESHOLDS.winner_min_duplicates
      && (score >= PRESET_THRESHOLDS.winner_min_score || trendingScore >= PRESET_THRESHOLDS.winner_min_trending)
      && seenWithinWeek
      && hasRealThumbnail(ad);

    const funnelValue = detectFunnel(ad);
    const creativeKind = classifyCreativeKind(ad, funnelValue);
    const isActive = recentMinutes <= 7 * 24 * 60;
    // Quốc gia chuẩn hóa (chữ thường, trim) để API lọc bằng equality thay
    // vì regex 'i' + $or: regex không phân biệt hoa thường không dùng được
    // index (bài học page_name: 314168 docs / 50.7s). countries_lower là
    // hợp của 2 nguồn, giữ đúng ngữ nghĩa $or cũ (khớp 1 trong 2 là lọt).
    const countryMentionsLower = (Array.isArray(ad.country_mentions) ? ad.country_mentions : [])
      .map((c) => String(c).trim().toLowerCase()).filter(Boolean);
    const latestCountryLower = String(detailSummary.latest_detail_country || '').trim().toLowerCase();
    // countries_lower CHUẨN HÓA về mã ISO (vd 'USA'/'United States' ->
    // 'us'): API lọc equality theo mã nên giá trị thô dạng tên không bao
    // giờ khớp ('US' trả 0 dù doc có 'united states'). 'ALL' bị loại
    // (không phải 1 nước). country_mentions_lower/
    // latest_detail_country_lower giữ nguyên dạng thô cho đường fallback.
    const countriesLower = [...new Set([
      ...countryMentionsLower.map(canonicalizeCountryValue),
      canonicalizeCountryValue(detailSummary.latest_detail_country),
    ].filter(Boolean))];
    // Fallback suy luận (chỉ khi rỗng — không ghi đè nhãn Meta). Ghi dấu
    // country_inferred để phân biệt với nhãn thật (xem
    // inferCountryFromVietnamese + inferCountryFromSeaScript +
    // inferCountryFromIndonesian).
    let countryInferred = false;
    if (countriesLower.length === 0) {
      const inferredCountry = inferCountryFromVietnamese(ad, domain) || inferCountryFromSeaScript(ad, domain) || inferCountryFromIndonesian(ad, domain);
      if (inferredCountry) {
        countriesLower.push(inferredCountry);
        countryInferred = true;
      }
    }
    const industryValue = classifyIndustry(ad);
    const presetPriorityValue = presetPriority(industryValue, creativeKind);
    return {
      ...ad,
      // first_seen khong bao gio duoc sau last_seen (du lieu crawler lech:
      // 'Lan dau phat hien' sau 'ngay ket thuc' la khong the). Kep ve <= last_seen.
      first_seen: (ad.first_seen && ad.last_seen) ? Math.min(ad.first_seen, ad.last_seen) : ad.first_seen,
      last_seen: ad.last_seen || ad.first_seen || null,
      ad_archive_id: archiveId,
      domain,
      ad_library_url: archiveId ? `https://www.facebook.com/ads/library/?id=${archiveId}` : null,
      score,
      duration_days: runDaysRounded,
      duplicates_count: duplicatesCount,
      duplicate_group_key: groupInfo.key,
      duplicate_group_size: groupInfo.size,
      is_group_rep: groupInfo.isRep,
      image_keys: mediaKeys(ad.images),
      video_keys: mediaKeys(ad.videos),
      page_ads_count: pageAds,
      domain_ads_count: domainAds,
      clones_count: clones,
      level: score >= 50 ? '🏆 LEGEND' : score >= 30 ? '🔥 WINNER' : score >= 15 ? '⚡ POTENTIAL' : 'REGULAR',
      scaling_score: scalingScoreCurrent,
      trending_score: trendingScore,
      estimated_spend_usd: spendReachData.estimated_spend_usd,
      estimated_spend_min_usd: spendReachData.estimated_spend_min_usd,
      estimated_spend_max_usd: spendReachData.estimated_spend_max_usd,
      estimated_reach: spendReachData.estimated_reach,
      estimated_reach_min: spendReachData.estimated_reach_min,
      estimated_reach_max: spendReachData.estimated_reach_max,
      estimated_spend: spendReachData.estimated_spend,
      estimated_spend_source: spendReachData.estimated_spend_source,
      estimated_spend_capped: spendReachData.estimated_spend_capped,
      cpm_used: spendReachData.cpm_used,
      spend_diversify: spendReachData.spend_diversify,
      spend_lang_mult: spendReachData.spend_lang_mult,
      // Tín hiệu thô để sau này build bộ lọc "Quảng cáo mới lên",
      // "Ready to Scale", "Đang chạy mạnh". Ngưỡng chỉ là gợi ý,
      // chỉnh khi build filter thật.
      filter_signals: {
        age_days: Math.round(durationDays),
        run_days: runDaysRounded,
        is_new: durationDays <= 7,
        recent_minutes: Math.round(recentMinutes),
        is_recently_seen: recentMinutes < 60,
        is_new_ad: isNewAd,
        is_ready_to_scale: isReadyToScale,
        is_weekly_winner: isWeeklyWinner,
        // OTHER = ngoài VN/Thái/Campuchia/Lào (gồm EU/Mỹ và ad chưa có
        // nhãn nước; chốt 27/11/2026): cờ tính sẵn để API lọc bằng
        // equality boolean thay vì $ne/$nin (xem fix OTHER 11/11: $ne
        // không dùng được index -> đếm >25s -> FE timeout rồi trả 0).
        // Tính SAU fallback suy luận nên ad suy luận VN/TH/KH/LA không
        // lọt vào OTHER.
        is_other: isOtherCountry(countriesLower),
        // Cờ bạc / spam (17/11): analyzer gán theo creativeKind để API chặn cứng khỏi kết quả.
        is_gambling: creativeKind === 'gambling',
        is_spam: creativeKind === 'spam',
        // Tín dụng (18/11): cùng tầng giải trí (rank 2) — ẩn mặc định, xuống cuối khi hiện.
        is_credit: creativeKind === 'credit',
        // Dịch vụ (19/11): cùng tầng giải trí/tín dụng — ẩn mặc định, không vào win tier.
        is_service: creativeKind === 'service',
        seen_within_week: seenWithinWeek,
        duplicates_count: duplicatesCount,
        page_ads_count: pageAds,
        domain_ads_count: domainAds,
        scaling_score: scalingScoreCurrent,
        trending_score: trendingScore,
        burst,
        delta,
        smooth_delta: smooth,
        spend_min_usd: spendReachData.estimated_spend_min_usd,
        spend_max_usd: spendReachData.estimated_spend_max_usd
      },
      scaling_level: scalingLevelFor(scalingScore, runDaysRounded),
      delta,
      smooth_delta: smooth,
      burst,
      fallback_growth: fallback,
      funnel: funnelValue,
      industry: industryValue,
      ad_language: adLanguage,
      preset_priority: presetPriorityValue,
      creative_kind: creativeKind,
      creative_rank: CREATIVE_KINDS[creativeKind],
      // "Đang chạy" = còn thấy trong 7 ngày qua (last_seen, ms). Quy tắc
      // này PHẢI khớp buildActiveCondition trong searchApi.js (cùng 7
      // ngày). Trước đây analyzer không ghi is_active nên lọc trạng thái
      // ở API luôn trả 0.
      is_active: isActive,
      page_name_lower: String(ad.page_name || '').toLowerCase(),
      domain_lower: String(domain || '').toLowerCase(),
      country_mentions_lower: countryMentionsLower,
      latest_detail_country_lower: latestCountryLower,
      countries_lower: countriesLower,
      country_inferred: countryInferred,
      ...detailSummary,
      keyword_frequency: (Array.isArray(ad.keyword_mentions) ? ad.keyword_mentions : []).length,
      country_frequency: (Array.isArray(ad.country_mentions) ? ad.country_mentions : []).length
    };
  });
}

// ===== DATABASE BULK WRITES =====
async function updateAdsCollection(col, analyzedAds) {
  let written = 0;
  let skipped = 0;
  // Ghi theo lát 1000: dựng ops rồi ghi ngay từng lát, không giữ toàn bộ
  // ops của cả batch trong RAM (batch lớn + doc nặng = OOM). 1000 op/lần
  // vẫn dưới message 16MB của Mongo.
  for (let s = 0; s < analyzedAds.length; s += 1000) {
    const ops = [];
    for (const ad of analyzedAds.slice(s, s + 1000)) {
      const _rawArchiveId = ad.ad_archive_id || ad.ad_id || ad.id;
      const archiveId = _rawArchiveId ? String(_rawArchiveId) : null; // ép String (xem ghi chú ở pass 2)
      if (!archiveId) { skipped++; continue; } // thiếu ID thì bỏ qua (tránh gom nhầm khi upsert)
      ad.analyzed_at = Date.now(); // 1 gia tri duy nhat cho Mongo + ES (sync chay ngay sau, sort/freshness khong lech)
      const { _id, ...rest } = ad; // _id của DB crawler không mang sang (tránh lỗi immutable _id)
      ops.push({
        updateOne: {
          filter: { ad_archive_id: archiveId },
          update: {
            $set: {
              ...rest,
              ad_archive_id: archiveId, // chuẩn hóa ID, giữ ad_archive_id trong document
              analyzed_at: ad.analyzed_at
            }
          },
          upsert: true
        }
      });
    }
    if (ops.length) {
      await col.bulkWrite(ops);
      written += ops.length;
    }
  }
  if (skipped) console.log(`⚠️ [DB Ads] Bỏ qua ${skipped} ad thiếu ID (không có ad_archive_id/ad_id/id).`);
  if (written) {
    console.log(`💾 [DB Ads] Đã cập nhật (Bulk Write) ${written} bản ghi.`);
  }
}

// Key ổn định của 1 media item: bỏ query/fragment của URL (oe/oh hết hạn
// làm URL đổi nhưng file vẫn là 1) — cùng file re-sign vẫn chung 1 key.
// Item có thể là string URL hoặc object {original_image_url|video_url|url|
// image|src}. URL không parse được thì giữ nguyên chuỗi.
function mediaItemUrl(item) {
  if (!item) return null;
  if (typeof item === 'string') return item.trim() || null;
  return (item.original_image_url || item.video_url || item.url || item.image || item.src || null);
}
function mediaKey(url) {
  const u = (url || '').trim();
  if (!u) return null;
  try {
    const parsed = new URL(u);
    return (parsed.origin + parsed.pathname).toLowerCase();
  } catch { return u; }
}
function mediaKeys(media) {
  const out = [];
  for (const item of Array.isArray(media) ? media : []) {
    const k = mediaKey(mediaItemUrl(item));
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

// --- Tin hieu MUA ---
// Cum tu chi ro ad la quang cao BAN HANG (co y dinh mua): Buy, Sale, Mua,
// Dat hang, Them vao gio, Giam gia, Freeship... — Viet + Anh.
// Chi con dung o isSpamCreative (phan loai search): ad co tin hieu mua thi
// KHONG phai spam — tranh danh nham ad ban hang co nhieu emoji.
const BUY_SIGNAL_PATTERNS = [
  /mua ngay|mua hàng|đặt hàng|đặt mua|mua 1 tặng 1|mua 1 được 1|giỏ hàng|thêm vào giỏ|thanh toán|giảm giá|khuyến mãi|freeship|miễn phí vận chuyển|giao hàng|giao nhanh|ship cod|\bcod\b|chỉ còn|số lượng có hạn|ưu đãi|giá chỉ|giá sale|chính hãng|bảo hành|đổi trả|đặt mua ngay|mua tại|mua ở|mua online/i,
  /buy now|buy today|shop now|order now|add to cart|free shipping|\bshipping\b|\bcheckout\b|limited offer|get yours|order today|save \d+%|\d+% off|\bdeal\b|\bsale\b|\bdiscount\b|only \$\d+|\bprice\b|\bbuy\b/i,
];
// true neu ad co tin hieu mua (headline/text/description/CTA).
function hasBuySignal(ad) {
  if (!ad || typeof ad !== 'object') return false;
  const hay = [ad.headline, ad.text, ad.description, ad.cta].filter(Boolean).join(' ').toLowerCase();
  if (!hay) return false;
  for (const re of BUY_SIGNAL_PATTERNS) if (re.test(hay)) return true;
  return false;
}

// ===== ELASTICSEARCH SYNC (full-ES search, 11/12/2026) =====
// Adapt TU Phase 0 (d1456b60) chi mapping + buildElasticDoc + export; KHONG
// merge nguyen nhanh do (se hoi sinh Winning Products / revert is_other /
// mat Indo, credit, repairGroupReps). Khac Phase 0 o diem quan trong nhat:
// KHONG bia default cho field loc/sort. Mongo phan biet missing voi 0/''
// /false (vd is_group_rep missing bi {is_group_rep:true} loai, preset_priority
// missing bi $exists loai, score missing khong khop range), nen doc ES chi
// ghi field khi dung kieu; missing/null/sai kieu thi BO field khoi doc.
// Field phu tinh luc index (deu tuong duong semantics Mongo cua searchApi):
// - has_real_thumbnail: dung REAL_THUMBNAIL_COND cua searchApi (thumbnail_r2
//   la chuoi khac rong VA khong chua ".mp4" o BAT KY dau, khong phan biet hoa
//   thuong). LUU Y khac hasRealThumbnail() o tren (chi .jpg cuoi chuoi, dung
//   chon dai dien nhom/co preset) — hai khai niem khac nhau, dung tron.
// - level_lower: level.toLowerCase() de wildcard substring khong phan biet
//   hoa thuong nhu regex /i cua Mongo.
// - domain_suffixes: moi hau to sau dau cham cua domain_lower
//   ("a.b.vn" -> ["b.vn","vn"]); term domain_suffixes=d tuong duong regex
//   \.d$ (subdomain), khong can leading wildcard.
// - es_schema_version=2: dau hieu doc da sync bang code nay; searchApi dung
//   lam readiness (mapping co field nhung chua FULL thi chua duoc bat co).
const ELASTIC_SCHEMA_VERSION = 2;

function searchThumbnailOk(ad) {
  const t = ad && ad.thumbnail_r2;
  return typeof t === 'string' && t !== '' && !/\.mp4/i.test(t);
}
function domainSuffixesOf(domainLower) {
  if (typeof domainLower !== 'string' || !domainLower.includes('.')) return null;
  const out = [];
  let rest = domainLower;
  while (rest.includes('.')) {
    rest = rest.slice(rest.indexOf('.') + 1);
    if (rest) out.push(rest);
  }
  return out.length ? out : null;
}

function buildElasticDoc(ad) {
  const doc = {
    ad_archive_id: String(ad.ad_archive_id || ad.ad_id || ad.id),
    es_schema_version: ELASTIC_SCHEMA_VERSION,
    has_real_thumbnail: searchThumbnailOk(ad),
  };
  const putString = (k) => { if (typeof ad[k] === 'string') doc[k] = ad[k]; };
  const putNumber = (k) => { if (typeof ad[k] === 'number' && Number.isFinite(ad[k])) doc[k] = ad[k]; };
  const putBool = (k) => { if (typeof ad[k] === 'boolean') doc[k] = ad[k]; };
  // Text (copy_to full_text_search) + field hien thi cu van sync nhu truoc.
  // 4 field text search normalize NFC truoc khi index: multi-field .exact
  // (giu dau, xem mapping) index cung 1 _source voi field folded nen khong
  // chuan hoa rieng tung sub-field duoc; NFC o day + NFC o query (searchApi)
  // de doc NFD (clipboard/macOS/crawler) van khop exact nhu doc NFC. Folded
  // analyzer (asciifolding) khong doi token, _source ES khong dung de hien
  // thi (list lay tu Mongo) nen khong doi noi dung user thay.
  for (const k of ['text', 'headline', 'description', 'page_name']) {
    if (typeof ad[k] === 'string') doc[k] = ad[k].normalize('NFC');
  }
  for (const k of ['ad_library_url',
    'domain', 'level', 'estimated_spend', 'estimated_spend_source', 'funnel',
    'industry', 'scaling_level', 'page_name_lower', 'domain_lower',
    'creative_kind', 'duplicate_group_key']) putString(k);
  for (const k of ['start_date', 'score', 'estimated_spend_usd',
    'estimated_spend_min_usd', 'estimated_spend_max_usd', 'estimated_reach',
    'estimated_reach_min', 'estimated_reach_max', 'duplicates_count',
    'duplicate_group_size', 'preset_priority', 'duration_days',
    'scaling_score', 'trending_score', 'last_seen', 'first_seen',
    'analyzed_at', 'creative_rank', 'seen_count']) putNumber(k);
  for (const k of ['is_group_rep', 'estimated_spend_capped', 'country_inferred', 'is_active']) putBool(k);
  if (Array.isArray(ad.countries_lower)) {
    doc.countries_lower = ad.countries_lower.filter((v) => typeof v === 'string');
  }
  if (typeof ad.level === 'string') doc.level_lower = ad.level.toLowerCase();
  const suffixes = domainSuffixesOf(ad.domain_lower);
  if (suffixes) doc.domain_suffixes = suffixes;
  if (ad.filter_signals && typeof ad.filter_signals === 'object') {
    const signals = {};
    for (const k of ['is_new_ad', 'is_ready_to_scale', 'is_weekly_winner', 'is_other',
      'is_gambling', 'is_spam', 'is_recently_seen', 'is_credit', 'is_service']) {
      if (typeof ad.filter_signals[k] === 'boolean') signals[k] = ad.filter_signals[k];
    }
    if (Object.keys(signals).length) doc.filter_signals = signals;
  }
  return doc;
}

// Mapping day du field loc/sort/text/freshness cua searchApi. last_seen/
// first_seen/analyzed_at la SO ms (long), chi start_date la date epoch_second
// nhu index cu. Khong index normalized_text/link/thumbnail_r2/image_keys...:
// khong endpoint ES nao loc chung (similar/detail van Mongo), index them chi
// phinh dia + heap 1GB. vietnamese_analyzer giu nguyen (folded, recall khong
// dau). Them multi-field .exact cho 4 field text (17/12/2026): analyzer
// built-in 'standard' = standard tokenizer + lowercase, GIU dau (dep/đẹp/
// dẹp/dep khac token) de searchApi boost dung dau khi user go co dau.
// Dung built-in thay vi custom analyzer co chu dich: index live chua co
// analyzer custom trong settings, them analyzer moi phai close index +
// update settings + open (downtime); built-in thi PUT _mapping them
// multi-field vao index dang chay duoc ngay, khong dong index. NFC khong
// lam bang char filter (icu_normalizer can plugin ICU, chua xac nhan co
// tren VM) ma chuan hoa o buildElasticDoc (doc) + searchApi (query).
// .exact khong copy_to, khong them _source (multi-field dung chung source
// field goc): chi them inverted index (postings+positions+norms) cua 4
// field nay, tuong duong ban copy thu 3 cua token text (field folded +
// full_text_search copy_to da la 2 ban). Doc cu chi co .exact sau khi duoc
// index lai (FULL sync ghi de tung doc); truoc do clause exact khong khop
// doc nao nhung folded must van tra ket qua nhu cu (xem searchApi).
// KHONG nang ELASTIC_SCHEMA_VERSION: .exact chi la boost cong them, khong
// phai dieu kien readiness; nang version se lam probe searchApi (dem
// es_schema_version=2 >=90%) rot xuong fallback Mongo cho toi khi FULL xong.
const foldedTextField = () => ({
  type: 'text',
  analyzer: 'vietnamese_analyzer',
  copy_to: 'full_text_search',
  fields: { exact: { type: 'text', analyzer: 'standard' } },
});
const ELASTIC_INDEX_MAPPINGS = {
  properties: {
    ad_archive_id: { type: 'keyword' },
    text: foldedTextField(),
    headline: foldedTextField(),
    description: foldedTextField(),
    page_name: foldedTextField(),
    domain: { type: 'keyword' },
    score: { type: 'double' },
    level: { type: 'keyword' },
    level_lower: { type: 'keyword' },
    estimated_spend_usd: { type: 'double' },
    estimated_spend_min_usd: { type: 'double' },
    estimated_spend_max_usd: { type: 'double' },
    estimated_reach: { type: 'long' },
    estimated_reach_min: { type: 'long' },
    estimated_reach_max: { type: 'long' },
    estimated_spend: { type: 'keyword' },
    estimated_spend_source: { type: 'keyword' },
    estimated_spend_capped: { type: 'boolean' },
    duplicates_count: { type: 'long' },
    duplicate_group_size: { type: 'long' },
    duplicate_group_key: { type: 'keyword' },
    is_group_rep: { type: 'boolean' },
    preset_priority: { type: 'long' },
    duration_days: { type: 'double' },
    scaling_score: { type: 'double' },
    trending_score: { type: 'double' },
    ad_library_url: { type: 'keyword' },
    funnel: { type: 'keyword' },
    scaling_level: { type: 'keyword' },
    industry: { type: 'keyword' },
    country_inferred: { type: 'boolean' },
    countries_lower: { type: 'keyword' },
    page_name_lower: { type: 'keyword' },
    domain_lower: { type: 'keyword' },
    domain_suffixes: { type: 'keyword' },
    last_seen: { type: 'long' },
    first_seen: { type: 'long' },
    analyzed_at: { type: 'long' },
    creative_rank: { type: 'long' },
    creative_kind: { type: 'keyword' },
    is_active: { type: 'boolean' },
    seen_count: { type: 'long' },
    has_real_thumbnail: { type: 'boolean' },
    es_schema_version: { type: 'long' },
    start_date: { type: 'date', format: 'epoch_second' },
    full_text_search: { type: 'text', analyzer: 'vietnamese_analyzer' },
    filter_signals: {
      properties: {
        is_new_ad: { type: 'boolean' },
        is_ready_to_scale: { type: 'boolean' },
        is_weekly_winner: { type: 'boolean' },
        is_other: { type: 'boolean' },
        is_gambling: { type: 'boolean' },
        is_spam: { type: 'boolean' },
        is_recently_seen: { type: 'boolean' },
        is_credit: { type: 'boolean' },
        is_service: { type: 'boolean' },
      },
    },
  },
};

// Ke hoach cap nhat index CU (thuan, test duoc): chi THEM field thieu bang
// PUT _mapping, khong doi kieu field da co. Field text da co ma thieu
// multi-field .exact thi them sub-field (PUT _mapping ho tro them
// multi-field vao field dang ton tai; doc cu chi populate .exact khi index
// lai o FULL). .exact da co ma sai type/analyzer = conflict (khong tu doi
// analyzer cua sub-field da index). Ngoai le tuong thich da biet:
// industry/estimated_spend_source tren index live nhieu kha nang la dynamic
// text + .keyword (sync cu ghi ma mapping khong khai) — industry dung
// industry.keyword luc query (searchApi tu do), estimated_spend_source
// khong bi loc. Moi xung dot kieu khac = conflicts, caller phai dung ro
// rang thay vi sync vao mapping sai roi search rong am tham.
function planElasticMappingUpdate(existingProps) {
  const existing = existingProps || {};
  const wanted = ELASTIC_INDEX_MAPPINGS.properties;
  const propertiesToAdd = {};
  const conflicts = [];
  let industryField = 'industry';
  for (const [name, spec] of Object.entries(wanted)) {
    const cur = existing[name];
    if (!cur) { propertiesToAdd[name] = spec; continue; }
    if (name === 'filter_signals') {
      const curSub = cur.properties || {};
      const addSub = {};
      for (const [sub, subSpec] of Object.entries(spec.properties)) {
        if (!curSub[sub]) addSub[sub] = subSpec;
        else if (curSub[sub].type !== subSpec.type) conflicts.push(`filter_signals.${sub}: live=${curSub[sub].type} can=${subSpec.type}`);
      }
      if (Object.keys(addSub).length) propertiesToAdd.filter_signals = { properties: addSub };
      continue;
    }
    if (cur.type === spec.type) {
      if (spec.fields) {
        const curFields = cur.fields || {};
        const addFields = {};
        for (const [sub, subSpec] of Object.entries(spec.fields)) {
          const curSub = curFields[sub];
          if (!curSub) addFields[sub] = subSpec;
          // ES co the khong tra analyzer trong getMapping khi la mac dinh
          // 'standard' — thieu analyzer nghia la standard, khong phai xung
          // dot (neu khong, FULL thu 2 se tu dung oan).
          else if (curSub.type !== subSpec.type
            || (subSpec.analyzer && (curSub.analyzer || 'standard') !== subSpec.analyzer)) {
            conflicts.push(`${name}.${sub}: live=${curSub.type}/${curSub.analyzer || 'standard'} can=${subSpec.type}/${subSpec.analyzer || '-'}`);
          }
        }
        // PUT _mapping them multi-field vao field DA CO: phai khai lai
        // NGUYEN spec cua field goc (type + analyzer + copy_to + moi tham
        // so bat bien khac) roi chi thay fields bang sub-field moi. Thieu
        // analyzer thi ES hieu la 'default' va nem illegal_argument_
        // exception "Cannot update parameter [analyzer] from
        // [vietnamese_analyzer] to [default]" (loi FULL production
        // 19/12/2026); thieu copy_to cung bi coi la doi mapping.
        // Sub-field cu khac (neu co) khong khai lai thi ES giu nguyen.
        if (Object.keys(addFields).length) {
          propertiesToAdd[name] = { ...spec, fields: addFields };
        }
      }
      continue;
    }
    if ((name === 'industry' || name === 'estimated_spend_source')
      && cur.type === 'text' && cur.fields && cur.fields.keyword && cur.fields.keyword.type === 'keyword') {
      if (name === 'industry') industryField = 'industry.keyword';
      continue;
    }
    conflicts.push(`${name}: live=${cur.type} can=${spec.type}`);
  }
  if (existing.industry && existing.industry.type === 'text'
    && existing.industry.fields && existing.industry.fields.keyword) industryField = 'industry.keyword';
  return { propertiesToAdd, conflicts, industryField };
}

async function syncToElasticsearch(esClient, analyzedAds) {
  if (!analyzedAds || analyzedAds.length === 0) return;

  let allOk = true;
  // Ghi theo lát 1000 để không giữ toàn bộ docs ES của cả batch trong RAM.
  for (let s = 0; s < analyzedAds.length; s += 1000) {
    const docs = analyzedAds.slice(s, s + 1000)
      .filter(ad => ad.ad_archive_id || ad.ad_id || ad.id)
      .map(buildElasticDoc);
    if (!docs.length) continue;
    const operations = docs.flatMap(ad => [
      { index: { _index: ELASTIC_INDEX, _id: ad.ad_archive_id } },
      ad
    ]);
    try {
      const response = await esClient.bulk({ refresh: false, operations });
      if (response.errors) {
        allOk = false;
        const failed = (response.items || []).filter(it => it.index?.error).slice(0, 5);
        console.error(`⚠️ [Elasticsearch Sync] Có document lỗi (hiện 5 đầu):`, JSON.stringify(failed).slice(0, 1000));
      }
    } catch (error) {
      console.error('❌ [Elasticsearch Sync] Lỗi nghiêm trọng:', error?.message || error);
      return false;
    }
  }
  return allOk;
}

// Sửa đại diện nhóm duplicate (09/12/2026): ad đến trong lúc FULL, sau
// khi pass 1 quét xong, thì pass 2 không có entry trong groupMap nên coi
// mỗi ad là nhóm riêng (duplicate_group_size=1, is_group_rep=true cho
// cả nhóm) → trang search hiện trùng nhau cả trang. Bước này chạy cuối
// FULL (sau flushBatch cuối), gom lại đúng mỗi nhóm 1 đại diện theo đúng
// luật chọn của accumulateGroupMap (ưu tiên ảnh thật .jpg, rồi chạy sớm
// nhất, hòa thì id nhỏ nhất thắng), hạ cờ các bản sao và sửa kích thước
// nhóm. Idempotent: nhóm nào đã đúng (1 đại diện) thì không chạm.
// Phạm vi: chỉ sửa nhóm có >1 đại diện. Nhóm pass 1 chỉ thấy 1 phần
// (1 đại diện đúng nhưng size thiếu) thì cờ vẫn đúng nên list chỉ hiện
// 1 thẻ — size thiếu là lệch hiển thị nhỏ, ngoài phạm vi lần này.
// Mongo là nguồn thật; ES chỉ đồng bộ best-effort (lỗi ES không làm
// hỏng FULL, ES sẽ tự lành ở lần sync theo batch của FULL sau).
async function repairGroupReps(analyzedAdsCol, esClient) {
  let groupsFixed = 0;
  let adsDemoted = 0;
  let brokenKeys;
  try {
    brokenKeys = await analyzedAdsCol.aggregate([
      { $match: { duplicate_group_key: { $ne: null }, is_group_rep: true } },
      { $group: { _id: '$duplicate_group_key', repCount: { $sum: 1 } } },
      { $match: { repCount: { $gt: 1 } } },
      { $project: { _id: 1 } }
    ]).toArray();
  } catch (err) {
    console.warn('⚠️ [Repair Reps] Không quét được nhóm trùng, bỏ qua bước sửa:', err?.message || err);
    return { groupsFixed: 0, adsDemoted: 0, skipped: true };
  }
  if (!brokenKeys || brokenKeys.length === 0) {
    console.log('✅ [Repair Reps] Không có nhóm nào thừa đại diện.');
    return { groupsFixed: 0, adsDemoted: 0 };
  }
  const demotedIds = [];
  const esRepUpdates = []; // rep + size cua MOI thanh vien nhom da sua (ES la duong search, khong chi ha co)
  for (const { _id: key } of brokenKeys) {
    if (key == null) continue;
    try {
      const members = await analyzedAdsCol.find(
        { duplicate_group_key: key },
        { projection: { ad_archive_id: 1, start_date: 1, first_seen: 1, thumbnail_r2: 1, is_group_rep: 1, duplicate_group_size: 1 } }
      ).toArray();
      if (!members || members.length < 2) continue;
      // Chọn 1 đại diện — cùng luật với accumulateGroupMap.
      let rep = null;
      for (const m of members) {
        const id = m.ad_archive_id ? String(m.ad_archive_id) : null;
        if (!id) continue;
        const hasThumb = hasRealThumbnail(m);
        const startMs = groupStartMsOf(m);
        const takeOver = !rep
          || (hasThumb && !rep.hasThumb)
          || (hasThumb === rep.hasThumb && (startMs < rep.startMs || (startMs === rep.startMs && String(id) < String(rep.id))));
        if (takeOver) rep = { id, hasThumb, startMs };
      }
      if (!rep) {
        console.warn(`⚠️ [Repair Reps] Bỏ qua nhóm ${key}: không có thành viên nào có ID.`);
        continue;
      }
      const size = members.length;
      const demotedHere = members.filter(m => m.is_group_rep === true && String(m.ad_archive_id) !== rep.id);
      await analyzedAdsCol.bulkWrite([
        { updateMany: { filter: { duplicate_group_key: key, ad_archive_id: { $ne: rep.id } }, update: { $set: { is_group_rep: false, duplicate_group_size: size } } } },
        { updateMany: { filter: { duplicate_group_key: key, ad_archive_id: rep.id }, update: { $set: { is_group_rep: true, duplicate_group_size: size } } } }
      ]);
      groupsFixed += 1;
      adsDemoted += demotedHere.length;
      for (const m of demotedHere) demotedIds.push(String(m.ad_archive_id));
      for (const m of members) {
        if (m.ad_archive_id == null) continue;
        esRepUpdates.push({ id: String(m.ad_archive_id), is_group_rep: String(m.ad_archive_id) === rep.id, duplicate_group_size: size });
      }
    } catch (err) {
      console.warn(`⚠️ [Repair Reps] Bỏ qua nhóm ${key}:`, err?.message || err);
    }
  }
  // Dong bo ES best-effort: is_group_rep + duplicate_group_size cua MOI
  // thanh vien (ke ca dai dien duoc thang cap) — ES gio loc dedupe truc tiep
  // nen chi ha co nhu cu se de rep/size lech Mongo. Loi ES khong hong FULL;
  // FULL sau sync lai toan bo.
  if (esRepUpdates.length > 0 && esClient && typeof esClient.bulk === 'function') {
    try {
      for (let s = 0; s < esRepUpdates.length; s += 1000) {
        const operations = esRepUpdates.slice(s, s + 1000).flatMap(u => [
          { update: { _index: ELASTIC_INDEX, _id: u.id } },
          { doc: { is_group_rep: u.is_group_rep, duplicate_group_size: u.duplicate_group_size } }
        ]);
        const response = await esClient.bulk({ refresh: false, operations });
        if (response && response.errors) {
          const failed = (response.items || []).filter(it => it.update?.error).slice(0, 5);
          console.warn('⚠️ [Repair Reps] ES có document lỗi (hiện 5 đầu):', JSON.stringify(failed).slice(0, 1000));
        }
      }
    } catch (err) {
      console.warn('⚠️ [Repair Reps] Đồng bộ ES thất bại (Mongo đã sửa xong, ES sẽ tự lành ở FULL sau):', err?.message || err);
    }
  }
  console.log(`🔧 [Repair Reps] Đã sửa ${groupsFixed} nhóm, hạ ${adsDemoted} bản sao xuống không-đại-diện.`);
  return { groupsFixed, adsDemoted };
}

async function ensureIndexExists(esClient) {
  const exists = await esClient.indices.exists({ index: ELASTIC_INDEX });
  if (exists) {
    // Index cu: PUT them field thieu (khong downtime, khong doi kieu field
    // da co). Xung dot kieu khong tuong thich thi DUNG ro rang truoc FULL —
    // sync 3,5h vao mapping sai roi search rong am tham la te nhat. Cach xu
    // ly khi dung: xem IMPLEMENTATION.md (kiem tra GET _mapping, phuong an
    // xoa index + FULL lai chi khi Bryan chot).
    const mapping = await esClient.indices.getMapping({ index: ELASTIC_INDEX });
    const first = Object.values(mapping || {})[0];
    const props = first?.mappings?.properties || mapping?.mappings?.properties || {};
    const plan = planElasticMappingUpdate(props);
    if (plan.conflicts.length) {
      throw new Error('[Elasticsearch] Mapping live xung dot kieu, khong sync: ' + plan.conflicts.join('; '));
    }
    const names = Object.keys(plan.propertiesToAdd);
    if (names.length) {
      await esClient.indices.putMapping({ index: ELASTIC_INDEX, properties: plan.propertiesToAdd });
      // Luu y: PUT _mapping chi khai bao field/sub-field moi (vd
      // text.exact); doc da index KHONG tu co du lieu o field moi. FULL
      // chay ngay sau day sync ghi de tung doc (bulk index theo _id) nen
      // .exact populate dan theo tien do FULL, day du khi FULL xong. Doc
      // stale khong con trong Mongo thi khong duoc ghi lai, van thieu
      // .exact (chi mat boost dung dau, folded van khop nhu cu).
      console.log('[Elasticsearch] Da them field mapping moi:', names.join(', '));
    }
    console.log('[Elasticsearch] industry query field:', plan.industryField);
    return false;
  }

  await esClient.indices.create({
    index: ELASTIC_INDEX,
    settings: {
      analysis: {
        analyzer: {
          vietnamese_analyzer: {
            type: 'custom',
            tokenizer: 'standard',
            filter: ['lowercase', 'asciifolding']
          }
        }
      }
    },
    mappings: ELASTIC_INDEX_MAPPINGS
  });
  return true;
}

// ===== MAIN: BATCH CHẠY TAY 1 LẦN/NGÀY (KHÔNG VÒNG LẶP, KHÔNG START SERVER) =====
// Analyzer chỉ tính toán: chạy 1 lượt FULL duy nhất rồi thoát. API search chạy
// riêng bằng searchApi.js (pm2, tiến trình khác). Không còn vòng lặp 60s,
// watermark hay initSearchServer — chạy tay `node analyzer.js` mỗi ngày 1 lần.
async function main() {
  const startedAt = Date.now();
  console.log(`[System] Analyzer chạy batch thủ công — PID ${process.pid}.`);

  const client = new MongoClient(MONGO_URI);

  try {
    await client.connect();
    console.log("💾 [DB] Kết nối thành công tới MongoDB Cluster.");
  } catch (dbErr) {
    console.error("❌ [DB Error] Không thể kết nối MongoDB.", dbErr.message);
    process.exit(1);
  }

  // Kết nối 2 DB (Nguồn crawler & Đích analyzer)
  const crawlerDb = client.db(CRAWLER_DB_NAME);
  const analyzerDb = client.db(ANALYZER_DB_NAME);

  const esClient = new Client({ node: ELASTICSEARCH_URL });

  try {
    await ensureIndexExists(esClient);

    const rawAdsCol = crawlerDb.collection('ads');
    const analyzedAdsCol = analyzerDb.collection('analyzed_ads');
    const productsCol = analyzerDb.collection('products');

    // Tạo index nếu chưa có index nào cùng key (tránh trùng khi tên khác nhau).
    async function ensureIndexes(col, specs) {
      let existing = [];
      try { existing = await col.indexes(); } catch (_) { /* collection mới: tạo hết */ }
      const existingKeys = new Set(existing.map(i => JSON.stringify(i.key)));
      for (const s of specs) {
        if (existingKeys.has(JSON.stringify(s.key))) {
          console.log(`⏭️ [DB Index] Bỏ qua ${s.name} (đã có index cùng key).`);
          continue;
        }
        await col.createIndex(s.key, { name: s.name, ...(s.unique ? { unique: true } : {}) });
        console.log(`✅ [DB Index] Đã tạo ${s.name}.`);
      }
    }

    // Khởi tạo các Index phân tích (giữ nguyên — API lọc theo cờ preset cần chúng)
    try {
      await ensureIndexes(analyzedAdsCol, [
        { key: { ad_archive_id: 1 }, name: "ad_archive_id_unique", unique: true },
        { key: { score: -1, analyzed_at: -1 }, name: "score_analyzed_sort" },
        { key: { estimated_spend_usd: -1 }, name: "spend_usd_sort" },
        { key: { estimated_reach: -1 }, name: "reach_sort" },
        { key: { trending_score: -1 }, name: "trending_sort" },
        { key: { duration_days: 1 }, name: "idx_duration_days" },
        { key: { last_seen: -1 }, name: "idx_last_seen" },
        { key: { 'filter_signals.is_new_ad': 1, start_date: -1 }, name: "idx_new_ad_flag" },
        { key: { 'filter_signals.is_ready_to_scale': 1, scaling_score: -1 }, name: "idx_scale_flag" },
        { key: { 'filter_signals.is_weekly_winner': 1, trending_score: -1 }, name: "idx_winner_flag" },
        { key: { 'filter_signals.is_new_ad': 1, creative_rank: 1, start_date: -1 }, name: "idx_new_ad_rank" },
        { key: { 'filter_signals.is_ready_to_scale': 1, creative_rank: 1, scaling_score: -1 }, name: "idx_scale_rank" },
        { key: { 'filter_signals.is_ready_to_scale': 1, creative_rank: 1, start_date: -1 }, name: "idx_scale_rank_start" },
        { key: { 'filter_signals.is_weekly_winner': 1, creative_rank: 1, trending_score: -1 }, name: "idx_winner_rank" },
        { key: { 'filter_signals.is_weekly_winner': 1, creative_rank: 1, start_date: -1 }, name: "idx_winner_rank_start" },
        { key: { 'filter_signals.is_weekly_winner': 1, creative_rank: 1, score: -1 }, name: "idx_winner_rank_score" },
        // Win tier GĐ1 (19/11): lọc ?win_tier=... — equality (tier, rep) -> sort -> range.
        // Ngân sách index: union 61 + _id = 62/64 trước đổi này; thêm 1 này thành 63/64 (còn 1 slot).
        { key: { win_tier: 1, is_group_rep: 1, last_seen: -1, start_date: -1 }, name: "idx_win_tier_rep_start" },
        { key: { page_name_lower: 1, start_date: -1 }, name: "idx_page_lower_start_date" },
        { key: { domain_lower: 1, start_date: -1 }, name: "idx_domain_lower_start_date" },
        { key: { is_active: 1, start_date: -1 }, name: "idx_is_active_start_date" },
        { key: { industry: 1, start_date: -1 }, name: "idx_industry_start_date" },
        { key: { industry: 1, score: -1 }, name: "idx_industry_score" },
        { key: { countries_lower: 1, score: -1 }, name: "idx_countries_lower_score" },
        { key: { funnel: 1, start_date: -1 }, name: "idx_funnel_start_date" },
        { key: { scaling_level: 1, start_date: -1 }, name: "idx_scaling_start_date" },
        { key: { estimated_spend: 1, start_date: -1 }, name: "idx_spend_tier_start_date" },
        { key: { duplicate_group_key: 1 }, name: "idx_group_key" },
        { key: { preset_priority: 1, creative_rank: 1, start_date: -1 }, name: "idx_preset_priority" },
        { key: { 'filter_signals.is_new_ad': 1, preset_priority: 1, start_date: -1 }, name: "idx_new_ad_priority" },
        { key: { 'filter_signals.is_ready_to_scale': 1, preset_priority: 1, scaling_score: -1 }, name: "idx_scale_priority" },
        { key: { 'filter_signals.is_weekly_winner': 1, preset_priority: 1, trending_score: -1 }, name: "idx_winner_priority" },
        // 3 index dem preset + dedupe (da tao truc tiep tren VM 04/11/2026, ghi vao code de build lai khong mat).
        // 16/11: sync key theo create-indexes.js + dua creative_rank len thu 3 o scale/winner (bound duoc rank cho dieu kien an phim; key cu rank sau range -> FETCH -> timeout).
        // 26/11: sync key theo create-indexes.js — sort fields truoc countries_lower (list new_ads het FETCH+sort in-memory).
        { key: { 'filter_signals.is_new_ad': 1, is_group_rep: 1, preset_priority: 1, creative_rank: 1, start_date: -1, last_seen: -1, countries_lower: 1, industry: 1 }, name: "idx_new_ad_rep_combo" },
        { key: { 'filter_signals.is_ready_to_scale': 1, is_group_rep: 1, creative_rank: 1, countries_lower: 1, preset_priority: 1, start_date: -1, scaling_score: -1, last_seen: -1, industry: 1 }, name: "idx_scale_rep_combo" },
        { key: { 'filter_signals.is_weekly_winner': 1, is_group_rep: 1, creative_rank: 1, countries_lower: 1, preset_priority: 1, start_date: -1, trending_score: -1, last_seen: -1, industry: 1 }, name: "idx_winner_rep_combo" },
        // Index dem/tim cham 05/11: filter + is_group_rep + sort — khong co
        // is_group_rep o giua, Mongo phai FETCH toan bo doc cua filter de
        // loc dai dien (nganh Khac 145k doc -> dem khong xong).
        // 20/11 (fix cham nganh): sync key theo create-indexes.js — chen creative_rank len thu 3 (kieu PR #46).
        // 29/11: sync key theo create-indexes.js — append estimated_spend (dem nganh+spend covered).
        { key: { industry: 1, is_group_rep: 1, creative_rank: 1, start_date: -1, last_seen: -1, estimated_spend: 1 }, name: "idx_industry_rep_start" },
        // 26/11: sync key theo create-indexes.js — chen creative_rank thu 3, start_date truoc last_seen (dem spend covered).
        { key: { estimated_spend: 1, is_group_rep: 1, creative_rank: 1, start_date: -1, last_seen: -1 }, name: "idx_spend_tier_rep_start" },
        { key: { scaling_level: 1, is_group_rep: 1, last_seen: -1, start_date: -1 }, name: "idx_scaling_rep_start" },
        { key: { scaling_score: -1, is_group_rep: 1, start_date: -1 }, name: "idx_scaling_score_rep_start" },
        { key: { domain_lower: 1, is_group_rep: 1, start_date: -1 }, name: "idx_domain_rep_start" },
        { key: { page_name_lower: 1, is_group_rep: 1, start_date: -1 }, name: "idx_page_rep_start" },
        // 17/11 (PR #46): creative_rank tu cuoi key len thu 3 — key cu khong bound duoc rank, dem VN rieng FETCH ~123k doc -> timeout 30s.
        { key: { countries_lower: 1, is_group_rep: 1, creative_rank: 1, start_date: -1, last_seen: -1 }, name: "idx_countries_rep_start" },
        // 11/12/2026: dong bo 2 compound nuoc tu create-indexes.js (truoc day chi
        // co o do nen FULL khong tu tao, hint searchApi co the tro vao index khong
        // ton tai). Key PHAI giong het create-indexes.js. Khong them slot moi neu
        // DB live da co 2 index nay (ensureIndexes bo qua khi trung key); neu chua
        // co thi day la 2 slot con lai trong ngan sach 62/64 — kiem tra getIndexes()
        // truoc khi deploy.
        { key: { countries_lower: 1, industry: 1, is_group_rep: 1, creative_rank: 1, start_date: -1, last_seen: -1 }, name: "idx_country_industry_rep_start" },
        { key: { countries_lower: 1, estimated_spend: 1, is_group_rep: 1, creative_rank: 1, start_date: -1, last_seen: -1 }, name: "idx_country_spend_tier_rep_start" },
        // OTHER (fix 11/11): cờ filter_signals.is_other thay $ne 'vn' —
        // equality boolean dùng được COUNT_SCAN. Giữ countries_lower trong
        // key để đường fallback $ne (trước FULL) vẫn kiểm tra từ index.
        // Cùng tên, khác key nên deploy PHẢI drop index cũ trước.
        // 16/11: chen creative_rank thu 3 — key cu khong co rank, dem OTHER FETCH -> timeout 25s, UI ra 0.
        // 26/11: sync key theo create-indexes.js — them estimated_spend o cuoi (dem OTHER+spend covered, bug 2).
        { key: { is_group_rep: 1, 'filter_signals.is_other': 1, creative_rank: 1, start_date: -1, last_seen: -1, estimated_spend: 1 }, name: "idx_other_rep_start" },
        // 2 index dem/sort khi dedupe bat (truoc day chi co trong
        // create-indexes.js, analyzer FULL khong tu tao).
        { key: { is_group_rep: 1, estimated_spend_usd: 1 }, name: "idx_group_rep_spend" },
        // Fix retest 06/11: Inactive find (rep + last_seen + sort start_date)
        // va combo new_ads+VN (flag + rep + country + sort) — thieu 2 index
        // nay thi find phai FETCH toan bo doc cua filter (UI Inactive 0 the,
        // combo 20-35s) du count da nhanh.
        // 16/11: dua creative_rank len thu 2 (bound duoc rank) — key cu bi planner bo qua, dem timeout 30s.
        { key: { is_group_rep: 1, creative_rank: 1, start_date: -1, last_seen: -1 }, name: "idx_group_rep_last_seen_start" },
        // 29/11: sync key theo create-indexes.js — append creative_rank + last_seen (dem nuoc+Ad moi covered).
        { key: { 'filter_signals.is_new_ad': 1, is_group_rep: 1, countries_lower: 1, start_date: -1, creative_rank: 1, last_seen: -1 }, name: "idx_new_ad_rep_country_start" },
        { key: { image_keys: 1 }, name: "idx_image_keys" },
        { key: { video_keys: 1 }, name: "idx_video_keys" },
        { key: { page_name_lower: 1, score: -1 }, name: "idx_page_lower_score" },
        { key: { domain_lower: 1, score: -1 }, name: "idx_domain_lower_score" }
      ]);

      await ensureIndexes(productsCol, [
        { key: { domain: 1 }, name: "domain_unique", unique: true },
        { key: { product_score: -1 }, name: "product_score_sort" }
      ]);

      await ensureIndexes(analyzerDb.collection('product_winners_daily'), [
        { key: { date: 1, rank: 1 }, name: "idx_winners_date_rank", unique: true },
        { key: { domain: 1, date: -1 }, name: "idx_winners_domain_date" }
      ]);

      await ensureIndexes(rawAdsCol, [
        { key: { last_seen: -1 }, name: "idx_crawler_last_seen" },
        { key: { first_seen: -1 }, name: "idx_crawler_first_seen" }
      ]);
    } catch (indexErr) {
      console.warn("⚠️ [DB Index] Lỗi tạo index, hệ thống vẫn tiếp tục hoạt động:", indexErr.message);
    }

    // Dataset anchor từ RAW ads (nguồn của cờ preset) trước khi flag:
    // cùng định nghĩa robust với searchApi (preset-anchor.js). Lỗi/null
    // -> fallback now như cũ, FULL vẫn chạy. Log rõ để verify deploy.
    const anchorNowMs = Date.now();
    const datasetAnchorMs = await computeDatasetAnchorMs(rawAdsCol, anchorNowMs);
    const anchorInfo = resolvePresetAnchor(datasetAnchorMs, anchorNowMs);
    console.log(`[PresetAnchor] data_as_of=${datasetAnchorMs === null ? 'null' : new Date(datasetAnchorMs).toISOString()} stale_days=${anchorInfo.staleDays} preset_anchor_applied=${anchorInfo.applied} preset_now=${new Date(anchorInfo.presetNowMs).toISOString()}`);

    console.log("⚡ [Analyzer] Bắt đầu lượt quét FULL duy nhất...");

    // PASS 1: quét nhẹ 1 lượt để đếm toàn cục (chỉ 4 field, không giữ document)
    const maps = emptyMaps();
    const statsCursor = rawAdsCol.find({}, {
      projection: { normalized_text: 1, text: 1, page_name: 1, link: 1, ad_archive_id: 1, ad_id: 1, id: 1, start_date: 1, first_seen: 1 }
    });
    for await (const a of statsCursor) countIntoMaps(maps, a);
    logMemory(`[Scanner] Pass 1 xong — unique texts (hash): ${maps.textKeys}, pages: ${Object.keys(maps.pageMap).length}, domains: ${Object.keys(maps.domainMap).length}`);

    // PASS 2: xử lý theo batch, dùng map toàn cục của pass 1
    const BATCH_SIZE = 750; // tang tu 500 len 750 (11/11: chay nhanh hon); ha xuong 200 neu RAM van cang (doc nang)
    let batch = [];
    let totalProcessed = 0;

    const flushBatch = async () => {
      const processedAds = analyzeAllAdsGlobally(batch, maps, { now: Date.now(), anchorMs: datasetAnchorMs });
      await updateAdsCollection(analyzedAdsCol, processedAds);
      await syncToElasticsearch(esClient, processedAds);
      totalProcessed += batch.length;
      batch = []; // giải phóng RAM cho mẻ tiếp theo
      logMemory('[Analyzer] Sau mẻ');
    };

    const cursor = rawAdsCol.find({}).batchSize(BATCH_SIZE);
    for await (const rawAd of cursor) {
      batch.push(rawAd);
      if (batch.length >= BATCH_SIZE) {
        console.log(`📊 [Analyzer] Đang xử lý mẻ ${BATCH_SIZE} quảng cáo... (Đã quét ${totalProcessed})`);
        await flushBatch();
      }
    }
    if (batch.length > 0) {
      console.log(`📊 [Analyzer] Đang xử lý mẻ cuối cùng gồm ${batch.length} quảng cáo...`);
      await flushBatch();
    }

    // Sửa đại diện nhóm duplicate (09/12): ad đến giữa FULL, sau pass 1,
    // bị pass 2 gắn đại diện hết → gom lại mỗi nhóm 1 đại diện (xem
    // repairGroupReps). Chạy sau pass 2, trước log hoàn thành.
    await repairGroupReps(analyzedAdsCol, esClient);

    if (totalProcessed > 0) {
      console.log(`✅ [Analyzer] Hoàn thành! Đã phân tích an toàn tổng cộng ${totalProcessed} quảng cáo.`);
    } else {
      console.log(`💤 [Scanner] Chưa có dữ liệu quảng cáo nào từ Crawler.`);
    }
    console.log(`⏱️ [Analyzer] Tổng thời gian chạy: ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`);
  } finally {
    await client.close().catch(() => {});
    try { if (typeof esClient.close === 'function') await esClient.close(); } catch (_) { /* bỏ qua */ }
  }
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => {
    console.error('❌ [Analyzer] Lỗi không xử lý được:', err);
    process.exit(1);
  });
}


// Export de test: require() KHONG chay main nua (require.main guard o tren); chay truc tiep node analyzer.js thi nhu cu.
module.exports = { detectShortDramaEntertainment, hasStrongProductEvidence, buildElasticDoc, ELASTIC_INDEX_MAPPINGS, ELASTIC_SCHEMA_VERSION, planElasticMappingUpdate, searchThumbnailOk, domainSuffixesOf, syncToElasticsearch, ensureIndexExists, classifyIndustry, INDUSTRY_CATEGORIES, PRESET_THRESHOLDS, classifyCreativeKind, CREATIVE_KINDS, hasGamblingSign, isSpamCreative, hasCreditSign, hasServiceSign, SERVICE_BLOCKLIST, presetPriority, PRESET_PRIORITY_INDUSTRIES, groupKeyFor, canonicalGroupText, stripUrlsAndPhones, GROUP_TEXT_PREFIX_LEN, accumulateGroupMap, selectGroupInfo, repairGroupReps, analyzeAllAdsGlobally, canonicalizeCountryValue, isGenericCreativeText, stripDiacritics, estimateSpendAndReach, SPEND_MODEL_CAPS, detectAdLanguage, inferCountryFromVietnamese, inferCountryFromSeaScript, inferCountryFromIndonesian, isOtherCountry, SPECIFIC_COUNTRY_CODES, hasBuySignal, BUY_SIGNAL_PATTERNS, mediaItemUrl, mediaKey, mediaKeys, cappedScalingScore, scalingLevelFor, SCALING_HARD_MAX_RUN_DAYS, SCALING_HARD_MAX_SCORE, calcGrowthFallback };

// sea-config.js — Cấu hình crawl Đông Nam Á (SEA) cho crawler.js (03/12/2026).
// Module thuần: KHÔNG require playwright/mongodb để test được độc lập.
// Thứ tự chạy các nước: TH -> ID -> KH -> LA. Mỗi nước 55–60 từ khóa,
// chạy theo vòng (round): vòng 1 = SEA_ROUND_SIZE từ đầu của mỗi nước
// (mặc định 30), hết vòng 1 tất cả các nước mới sang vòng 2 (30 từ còn
// lại). Mỗi block nước/vòng tối đa SEA_COUNTRY_MAX_HOURS (mặc định 4h),
// nghỉ SEA_REST_MINUTES (mặc định 60) + reset Chrome giữa các block
// (logic nằm ở crawler.js).
// Từ khóa TH/KH/LA lấy từ keywords-kh-th-lao.json (27/11/2026), ID bổ sung
// 03/12/2026 — toàn bộ hướng mua sắm/sản phẩm/gia dụng/tiện ích, tránh
// phim/game/tài chính/anime/manga/cờ bạc/tuyển dụng/giải trí/BĐS
// (validateSeaConfig chặn từ khóa chứa BANNED_KEYWORD_TERMS).

const SEA_COUNTRIES = [
  {
    code: 'TH',
    label: 'Thái Lan',
    keywords: [
      "เครื่องใช้ในบ้าน",
      "เครื่องใช้ไฟฟ้า",
      "อุปกรณ์ครัว",
      "เครื่องซักผ้า",
      "พัดลม",
      "เครื่องปั่น",
      "ราคาถูก",
      "โปรโมชั่น",
      "ลดราคา",
      "สั่งซื้อ",
      "ส่งฟรี",
      "สินค้าเกษตร",
      "ผัก",
      "ผลไม้",
      "ข้าว",
      "กาแฟ",
      "ปุ๋ย",
      "เมล็ดพันธุ์",
      "เสื้อผ้า",
      "เสื้อยืด",
      "เครื่องครัว",
      "หม้อ",
      "กระทะ",
      "มีด",
      "เขียง",
      "ช้อนส้อม",
      "แก้วน้ำ",
      "ขวดน้ำ",
      "กล่องข้าว",
      "ชั้นวางของ",
      "ตู้เสื้อผ้า",
      "โซฟา",
      "เตียง",
      "ที่นอน",
      "หมอน",
      "ผ้าห่ม",
      "ผ้าม่าน",
      "พรม",
      "โคมไฟ",
      "ไม้กวาด",
      "ไม้ถูพื้น",
      "น้ำยาล้างจาน",
      "ผงซักฟอก",
      "สบู่",
      "แชมพู",
      "ครีมกันแดด",
      "เซรั่ม",
      "ลิปสติก",
      "น้ำหอม",
      "กางเกง",
      "กระเป๋า",
      "รองเท้า",
      "นาฬิกา",
      "แว่นตา",
      "หูฟัง",
      "ลำโพง",
      "ที่ชาร์จ",
      "พาวเวอร์แบงค์"
    ],
  },
  {
    code: 'ID',
    label: 'Indonesia (Indo)',
    keywords: [
      "peralatan rumah tangga",
      "perlengkapan dapur",
      "peralatan masak",
      "kipas angin",
      "mesin cuci",
      "blender",
      "rice cooker",
      "dispenser",
      "kompor",
      "panci",
      "wajan",
      "pisau dapur",
      "botol minum",
      "lemari",
      "sofa",
      "kasur",
      "bantal",
      "gorden",
      "karpet",
      "lampu led",
      "pel lantai",
      "skincare",
      "serum wajah",
      "sunscreen",
      "lipstik",
      "parfum",
      "shampo",
      "sabun mandi",
      "vitamin",
      "baju wanita",
      "celana",
      "hijab",
      "sepatu sneakers",
      "sandal",
      "tas wanita",
      "dompet",
      "jam tangan",
      "kacamata",
      "mainan anak",
      "perlengkapan bayi",
      "popok bayi",
      "susu bayi",
      "makanan kucing",
      "makanan anjing",
      "kopi",
      "camilan",
      "charger hp",
      "headset",
      "speaker bluetooth",
      "power bank",
      "helm motor",
      "sepeda",
      "tenda camping",
      "kursi lipat",
      "jas hujan",
      "diskon",
      "gratis ongkir",
      "beli sekarang",
      "harga murah",
      "bayar di tempat"
    ],
  },
  {
    code: 'KH',
    label: 'Campuchia',
    keywords: [
      "គ្រឿងប្រើប្រាស់ក្នុងផ្ទះ",
      "គ្រឿងអគ្គិសនី",
      "សម្ភារៈផ្ទះបាយ",
      "ម៉ាស៊ីនបោកគក់",
      "កង្ហារ",
      "សម្លៀកបំពាក់",
      "អាវយឺត",
      "ខោ",
      "ស្បែកជើង",
      "កាបូប",
      "គ្រឿងសម្អាង",
      "ផលិតផលកសិកម្ម",
      "បន្លែ",
      "ផ្លែឈើ",
      "អង្ករ",
      "កាហ្វេ",
      "ជីកសិកម្ម",
      "គ្រាប់ពូជ",
      "តម្លៃថោក",
      "បញ្ចុះតម្លៃ",
      "ការផ្តល់ជូនពិសេស",
      "កម្ម៉ង់ទិញ",
      "ដឹកជញ្ជូនឥតគិតថ្លៃ",
      "ឆ្នាំង",
      "ខ្ទះ",
      "កាំបិត",
      "ជ្រុញ",
      "ស្លាបព្រា",
      "កែវទឹក",
      "ដបទឹក",
      "ប្រអប់បាយ",
      "ធ្នើរ",
      "ទូខោអាវ",
      "សាឡុង",
      "គ្រែ",
      "ពូក",
      "ខ្នើយ",
      "ភួយ",
      "វាំងនន",
      "កំរាល",
      "ចង្កៀង",
      "អំបោស",
      "សាប៊ូ",
      "សាប៊ូកក់សក់",
      "ឡេការពារកំដៅ",
      "សេរ៉ូម",
      "ក្រែមលាបមាត់",
      "ទឹកអប់",
      "អាវ",
      "នាឡិកា",
      "វ៉ែនតា",
      "កាស",
      "ឧបករណ៍បំពងសំឡេង",
      "ឆ្នាំងសាក",
      "ថ្មជំនួយ",
      "មួកសុវត្ថិភាព",
      "កង់",
      "ប្រដាប់ក្មេងលេង"
    ],
  },
  {
    code: 'LA',
    label: 'Lào',
    keywords: [
      "ເຄື່ອງໃຊ້ໃນບ້ານ",
      "ເຄື່ອງໃຊ້ໄຟຟ້າ",
      "ເຄື່ອງຄົວ",
      "ເຄື່ອງຊັກຜ້າ",
      "ພັດລົມ",
      "ເຄື່ອງປັ່ນ",
      "ລາຄາຖືກ",
      "ໂປຣໂມຊັນ",
      "ສ່ວນຫຼຸດ",
      "ສັ່ງຊື້",
      "ສົ່ງຟຣີ",
      "ເສື້ອຜ້າ",
      "ເສື້ອຍືດ",
      "ໂສ້ງ",
      "ກະໂປ່ງ",
      "ເກີບ",
      "ກະເປົ໋າ",
      "ໝວກ",
      "ແວ່ນຕາ",
      "ໂມງ",
      "ສາຍຄໍ",
      "ແຫວນ",
      "ເຄື່ອງສຳອາງ",
      "ລິບສະຕິກ",
      "ນ້ຳຫອມ",
      "ສະບູ",
      "ແຊມພູ",
      "ຄີມກັນແດດ",
      "ເຊຣັ່ມ",
      "ຢາຖູແຂ້ວ",
      "ແປງຖູແຂ້ວ",
      "ຜ້າຂົນຫນູ",
      "ຜ້າປູບ່ອນ",
      "ຫມອນ",
      "ຜ້າຫົ່ມ",
      "ຜ້າມ່ານ",
      "ພົມ",
      "ໂຄມໄຟ",
      "ຕູ້ເສື້ອຜ້າ",
      "ໂຊຟາ",
      "ຕຽງ",
      "ທີ່ນອນ",
      "ໝໍ້",
      "ກະທະ",
      "ມີດ",
      "ບ່ວງ",
      "ຈອກນ້ຳ",
      "ຂວດນ້ຳ",
      "ກ່ອງເຂົ້າ",
      "ໄມ້ຖູພື້ນ",
      "ນ້ຳຢາລ້າງຈານ",
      "ຜົງຊັກຟອກ",
      "ຫມໍ້ຫຸງເຂົ້າ",
      "ຫູຟັງ",
      "ລຳໂພງ",
      "ຜັກ",
      "ໝາກໄມ້",
      "ປຸ໋ຍ",
      "ເມັດພັນ"
    ],
  },
];

// Từ cấm trong từ khóa SEA (VN+EN): phim/game/tài chính/anime/manga/
// cờ bạc/tuyển dụng/giải trí/bất động sản.
const BANNED_KEYWORD_TERMS = [
  'phim', 'movie', 'film', 'game', 'casino', 'cờ bạc', 'tài chính',
  'finance', 'anime', 'manga', 'tuyển dụng', 'job', 'entertainment',
  'giải trí', 'bất động sản', 'real estate', 'nhà đất', 'slot', 'bet',
  'xổ số', 'lottery', 'crypto', 'forex', 'vay', 'loan',
];

// URL tìm kiếm Ads Library theo từ khóa + nước. Giống hệt URL crawler.js
// dùng trước đây, chỉ thay country=ALL bằng mã nước (mặc định 'ALL').
function buildSearchUrl(keyword, countryCode, today) {
  const country = countryCode || 'ALL';
  return `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${country}&is_targeted_country=false&media_type=all&q=${encodeURIComponent(keyword)}&search_type=keyword_unordered&sort_data[mode]=relevancy_monthly_grouped&sort_data[direction]=desc&start_date[min]=${today}&start_date[max]=`;
}

// Đã hết thời gian tối đa của 1 block nước chưa. maxMs null/0 -> không giới hạn.
function shouldStopBlock(startedAtMs, nowMs, maxMs) {
  if (!maxMs || maxMs <= 0 || !startedAtMs) return false;
  return nowMs - startedAtMs >= maxMs;
}

function keywordContainsBannedTerm(keyword) {
  const padded = ' ' + String(keyword || '').toLowerCase().trim() + ' ';
  for (const term of BANNED_KEYWORD_TERMS) {
    const t = term.toLowerCase();
    if (t.includes(' ')) {
      if (padded.includes(t)) return term;
    } else if (padded.includes(' ' + t + ' ')) {
      return term;
    }
  }
  return null;
}

// Chia danh sách từ khóa thành các vòng (round), mỗi vòng tối đa
// roundSize từ, giữ nguyên thứ tự. roundSize không hợp lệ (<=0) -> 1 vòng.
function splitRounds(keywords, roundSize) {
  const list = Array.isArray(keywords) ? keywords : [];
  const size = Math.floor(Number(roundSize));
  if (!size || size <= 0) return list.length ? [list] : [];
  const rounds = [];
  for (let i = 0; i < list.length; i += size) rounds.push(list.slice(i, i + size));
  return rounds;
}

// Kiểm tra cấu hình SEA. Trả mảng lỗi (rỗng = OK): code trùng, nước có
// <10 từ khóa, từ khóa rỗng/trùng trong cùng nước, từ khóa chứa từ cấm.
function validateSeaConfig(countries = SEA_COUNTRIES) {
  const errors = [];
  if (!Array.isArray(countries) || countries.length === 0) {
    errors.push('SEA_COUNTRIES rỗng hoặc không phải mảng');
    return errors;
  }
  const seenCodes = new Set();
  for (const c of countries) {
    const code = c && c.code;
    if (!code) { errors.push('Có nước thiếu code'); continue; }
    if (seenCodes.has(code)) errors.push(`Code nước bị trùng: ${code}`);
    seenCodes.add(code);
    const kws = Array.isArray(c.keywords) ? c.keywords : [];
    if (kws.length < 10) errors.push(`Nước ${code} có ít hơn 10 từ khóa (${kws.length})`);
    const seenKw = new Set();
    for (const kw of kws) {
      const k = String(kw || '').trim();
      if (!k) { errors.push(`Nước ${code} có từ khóa rỗng`); continue; }
      const lk = k.toLowerCase();
      if (seenKw.has(lk)) errors.push(`Nước ${code} trùng từ khóa: "${k}"`);
      seenKw.add(lk);
      const banned = keywordContainsBannedTerm(k);
      if (banned) errors.push(`Nước ${code} từ khóa "${k}" chứa từ cấm "${banned}"`);
    }
  }
  return errors;
}

module.exports = { SEA_COUNTRIES, BANNED_KEYWORD_TERMS, buildSearchUrl, shouldStopBlock, splitRounds, validateSeaConfig };

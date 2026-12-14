'use strict';
/**
 * scan-text.js — Logic thuần (không I/O): gấp dấu, token hóa, khớp đúng cụm
 * trong MỘT field, snippet, phân loại destination, luật báo lại +50%.
 *
 * Ngữ nghĩa keyword ĐÃ KHÓA:
 *  - Đúng cụm token liền nhau, đúng thứ tự, trong 1 field text|headline|description
 *    (không page_name, không vắt field).
 *  - Không dấu/hoa thường/NFD như nhau: "Đồng giá" = "dong gia" = "ĐỒNG GIÁ".
 *    Đổi lại sai dấu cùng token sau folding vẫn khớp (cùng lựa chọn với search PR #80).
 *  - 1 token = nguyên token ("ao" không khớp "aodai"/"bao").
 *  - Không near/prefix/OR token.
 * ES match_phrase chỉ sinh ứng viên; hàm ở đây post-verify trên Mongo doc mới quyết định.
 */
const { TEXT_FIELDS } = require('./scan-config');

/** Gấp dấu: NFD bỏ dấu tổ hợp, đ/Đ -> d, lowercase. */
function fold(s) {
  return String(s == null ? '' : s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'D')
    .toLowerCase();
}

/**
 * Token hóa giữ vị trí trong chuỗi GỐC để cắt snippet.
 * Token = dãy chữ/số Unicode (kèm dấu tổ hợp để NFD không chẻ token).
 * Trả [{folded, start, end}].
 */
function tokenizeWithOffsets(s) {
  const str = String(s == null ? '' : s);
  const out = [];
  const re = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
  let m;
  while ((m = re.exec(str)) !== null) {
    out.push({ folded: fold(m[0]), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

function foldedTokens(s) {
  return tokenizeWithOffsets(s).map((t) => t.folded);
}

/** Tìm cụm (mảng token đã gấp) liền nhau trong 1 field. Trả {start,end} ký tự gốc hoặc null. */
function findPhraseInField(fieldValue, phraseTokens) {
  if (!phraseTokens.length) return null;
  const toks = tokenizeWithOffsets(fieldValue);
  outer: for (let i = 0; i + phraseTokens.length <= toks.length; i++) {
    for (let j = 0; j < phraseTokens.length; j++) {
      if (toks[i + j].folded !== phraseTokens[j]) continue outer;
    }
    return { start: toks[i].start, end: toks[i + phraseTokens.length - 1].end };
  }
  return null;
}

function makeSnippet(fieldValue, hit, radius = 60) {
  const str = String(fieldValue || '');
  const from = Math.max(0, hit.start - radius);
  const to = Math.min(str.length, hit.end + radius);
  const core = str.slice(from, to).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${core}${to < str.length ? '…' : ''}`;
}

/**
 * Post-verify 1 doc với criteria đã chuẩn hóa.
 * Trả null nếu không đạt, hoặc {matched_keywords, matched_field, matched_snippet}.
 * - any: >=1 keyword khớp; all: mọi keyword khớp (mỗi keyword trong 1 field,
 *   các keyword khác nhau được ở field khác nhau).
 * - exclude: bất kỳ cụm loại trừ nào đúng cụm ở bất kỳ field nào trong 3 field => loại.
 */
function verifyText(doc, criteria) {
  for (const ex of criteria.exclude_keywords) {
    const toks = foldedTokens(ex);
    for (const f of TEXT_FIELDS) {
      if (findPhraseInField(doc[f], toks)) return null;
    }
  }
  const matched = [];
  let first = null;
  for (const kw of criteria.keywords) {
    const toks = foldedTokens(kw);
    let hit = null;
    for (const f of TEXT_FIELDS) {
      const h = findPhraseInField(doc[f], toks);
      if (h) { hit = { field: f, ...h }; break; }
    }
    if (hit) {
      matched.push(kw);
      if (!first) first = hit;
    } else if (criteria.keyword_mode === 'all') {
      return null;
    }
  }
  if (!matched.length) return null;
  return {
    matched_keywords: matched,
    matched_field: first.field,
    matched_snippet: makeSnippet(doc[first.field], first),
  };
}

// ---------------------------------------------------------------------------
// Destination từ cta/link (chỉ có ở Mongo; độ phủ live CHƯA đo — Unknown là
// trạng thái thật, không đoán thành messenger/landing).
// ---------------------------------------------------------------------------
const MESSENGER_CTA_TOKENS = [
  'send message', 'send whatsapp', 'whatsapp', 'messenger', 'chat now',
  'gui tin nhan', 'nhan tin', 'chat ngay', 'lien he qua messenger',
  'send_message', 'whatsapp_message', 'message_page',
];
const MESSENGER_HOSTS = new Set(['m.me', 'wa.me', 'api.whatsapp.com', 'chat.whatsapp.com', 'messenger.com', 'www.messenger.com']);

function parseHttpUrl(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  try {
    const u = new URL(v.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u : null;
  } catch { return null; }
}

function isFacebookHost(host) {
  return host === 'facebook.com' || host.endsWith('.facebook.com')
    || host === 'fb.com' || host.endsWith('.fb.com')
    || host === 'fb.me' || host === 'instagram.com' || host.endsWith('.instagram.com');
}

/**
 * messenger: link m.me/wa.me/whatsapp/messenger, link facebook.com/messages,
 *   hoặc CTA tin nhắn/WhatsApp.
 * landing: http(s) ngoài Facebook/Instagram.
 * unknown: còn lại (không link + CTA thường, link Facebook không phải messages…).
 * Link tin nhắn thắng CTA; CTA tin nhắn thắng landing? KHÔNG — link landing
 * thật là bằng chứng mạnh hơn nhãn CTA có thể cũ, nên link xét trước, CTA sau.
 */
function classifyDestination(doc) {
  const u = parseHttpUrl(doc && doc.link);
  if (u) {
    const host = u.hostname.toLowerCase();
    if (MESSENGER_HOSTS.has(host)) return 'messenger';
    if (isFacebookHost(host)) {
      if (/\/messages(\/|$)/i.test(u.pathname)) return 'messenger';
      // link Facebook khác: chưa kết luận, rơi xuống CTA
    } else {
      return 'landing';
    }
  }
  const cta = fold(doc && doc.cta).trim();
  if (cta && MESSENGER_CTA_TOKENS.some((t) => cta === t || cta.includes(t))) return 'messenger';
  return 'unknown';
}

/**
 * Luật báo lại: duplicate >= ceil(reference * 1.5) VÀ tăng tuyệt đối >= 2.
 * reference = mốc duplicate lúc baseline/lần báo gần nhất (số ĐẾM LẠI Mongo).
 * Vd 3->5 báo lại, 3->4 không, 2->4 có (ceil(3)=3 và +2), 10->14 không, 10->15 có.
 */
function shouldRenotify(referenceDuplicate, currentDuplicate) {
  if (!Number.isFinite(referenceDuplicate) || !Number.isFinite(currentDuplicate)) return false;
  if (referenceDuplicate <= 0) return false;
  return currentDuplicate >= Math.ceil(referenceDuplicate * 1.5)
    && currentDuplicate - referenceDuplicate >= 2;
}

module.exports = {
  fold, tokenizeWithOffsets, foldedTokens, findPhraseInField, makeSnippet,
  verifyText, classifyDestination, parseHttpUrl, shouldRenotify,
};

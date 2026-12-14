'use strict';
/**
 * scan-telegram.js — Digest text cho bộ quét.
 * V1 là TEXT, không ảnh: 1 digest gộp/bộ/lần chạy, ảnh xem trong tool qua
 * link (thumbnail có thể thiếu/.mp4 hết hạn, sendPhoto từng ad là spam).
 * Gửi bằng sendMessage KHÔNG parse_mode nên không cần escape Markdown/HTML;
 * vẫn làm sạch ký tự điều khiển và cắt độ dài từng trường để tin không vỡ.
 */
const { DIGEST_MAX_ITEMS } = require('./scan-config');

function clean(s, max = 120) {
  const str = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(str);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : str;
}

function fmtMark(iso) {
  if (!iso) return 'không rõ';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'không rõ';
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms));
}

const DESTINATION_LABEL = { messenger: 'Mess', landing: 'Landing', unknown: 'Chưa rõ dạng' };

/**
 * @param {object} a { set, runId, items (chỉ new/renotified), totalResults, marks, publicAppUrl }
 */
function buildDigest({ set, runId, items, marks, publicAppUrl }) {
  const base = String(publicAppUrl || 'https://ads-spy-tool.tech').replace(/\/+$/, '');
  const toolUrl = `${base}/bo-quet?set=${encodeURIComponent(set.id)}${runId ? `&run=${encodeURIComponent(runId)}` : ''}`;
  const shown = items.slice(0, DIGEST_MAX_ITEMS);
  const lines = [
    `Bộ quét "${clean(set.name, 80)}": ${items.length} sản phẩm cần xem`,
    `Dữ liệu: phân tích ${fmtMark(marks && marks.analyzed_at)} · ad mới nhất trong kho ${fmtMark(marks && marks.last_seen_max)} (giờ VN)`,
    '',
  ];
  shown.forEach((i, idx) => {
    const tag = i.state === 'renotified'
      ? `TĂNG NHÂN BẢN ${i.previous_duplicate_count ?? '?'} → ${i.duplicate_count}`
      : 'MỚI';
    lines.push(`${idx + 1}. [${tag}] ${clean(i.page_name, 60) || 'Page không tên'}`);
    const snippet = clean(i.matched_snippet || i.headline || i.text, 140);
    if (snippet) lines.push(`   ${snippet}`);
    lines.push(`   ${i.duplicate_count} bản cùng creative · ${i.duration_days ?? '—'} ngày · ${(i.countries || []).join('/') || '—'} · ${DESTINATION_LABEL[i.destination] || i.destination} · ${i.status === 'active' ? 'còn thấy ≤7 ngày' : 'không thấy >7 ngày'}${i.destination === 'landing' && i.landing_status !== 'not_checked' ? ` · landing: ${i.landing_status}` : ''}`);
    if (i.ad_library_url) lines.push(`   Library: ${i.ad_library_url}`);
  });
  if (items.length > shown.length) lines.push('', `…và ${items.length - shown.length} sản phẩm nữa trong tool.`);
  lines.push('', `Xem kết quả (có ảnh): ${toolUrl}`);
  let text = lines.join('\n');
  if (Array.from(text).length > 4000) text = Array.from(text).slice(0, 3950).join('') + `\n…\n${toolUrl}`;
  return text;
}

module.exports = { buildDigest, clean, fmtMark };

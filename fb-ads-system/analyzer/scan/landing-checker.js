'use strict';
/**
 * landing-checker.js — Kiểm tra landing còn sống, an toàn SSRF.
 * URL quảng cáo KHÔNG tin được; VM chứa Mongo/ES nội bộ.
 *
 * Luật: chỉ http/https; chặn localhost + IP private/loopback/link-local/
 * metadata/multicast/reserved sau DNS và sau MỖI redirect (tối đa 3);
 * timeout mỗi request; không đọc body (trần byte = hủy body ngay);
 * HEAD trước, 405/501 mới GET. 403/Cloudflare/429/5xx = unknown (không
 * phải dead); dead chỉ tín hiệu rõ: DNS fail, 404/410, connection refused.
 *
 * GIỚI HẠN ĐÃ BIẾT: fetch của Node resolve DNS lại sau lúc kiểm (TOCTOU/
 * DNS rebinding cửa hẹp). Bản này kiểm mọi địa chỉ DNS trả về trước mỗi
 * request và chặn hostname/IP nguy hiểm; muốn kín tuyệt đối cần pin IP ở
 * tầng agent — ghi trong BE-REPORT, không hứa quá.
 * deps tiêm được cho test: { dnsLookup, fetchFn }
 */
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');

const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 4000;

function urlHash(url) {
  return crypto.createHash('sha256').update(String(url)).digest('hex');
}

function ipv4ToInt(ip) {
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3] : null;
}
function inV4(ip, base, bits) {
  const a = ipv4ToInt(ip); const b = ipv4ToInt(base);
  if (a == null || b == null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}
const BLOCKED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local + metadata 169.254.169.254
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32],
];

function isBlockedIp(ip) {
  const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(s)) return BLOCKED_V4.some(([b, bits]) => inV4(s, b, bits));
  if (net.isIPv6(s)) {
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return true; // fe80::/10
    if (s.startsWith('fc') || s.startsWith('fd')) return true; // fc00::/7
    if (s.startsWith('ff')) return true; // multicast
    if (s.startsWith('2001:db8')) return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]);
    const mappedHex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16); const lo = parseInt(mappedHex[2], 16);
      return isBlockedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return false;
  }
  return true; // không phải IP hợp lệ => chặn
}

async function assertPublicUrl(raw, dnsLookup) {
  let u;
  try { u = new URL(String(raw)); } catch { return { ok: false, reason: 'invalid_url' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'bad_protocol' };
  if (u.username || u.password) return { ok: false, reason: 'credentials_in_url' };
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, reason: 'blocked_host' };
  }
  const bare = host.replace(/^\[|\]$/g, '');
  if (net.isIP(bare)) {
    return isBlockedIp(bare) ? { ok: false, reason: 'blocked_ip' } : { ok: true, url: u };
  }
  let addrs;
  try {
    addrs = await dnsLookup(host, { all: true, verbatim: true });
  } catch (e) {
    return { ok: false, reason: 'dns_fail', code: e && e.code };
  }
  const list = (Array.isArray(addrs) ? addrs : [addrs]).map((a) => (typeof a === 'string' ? a : a.address));
  if (!list.length) return { ok: false, reason: 'dns_fail' };
  if (list.some((ip) => isBlockedIp(ip))) return { ok: false, reason: 'blocked_ip' };
  return { ok: true, url: u };
}

function statusFromHttp(code) {
  if (code >= 200 && code < 300) return 'alive';
  if (code === 404 || code === 410) return 'dead';
  return 'unknown'; // 403 Cloudflare, 401, 429, 5xx…
}

function createLandingChecker({ dnsLookup = dns.lookup, fetchFn = fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  async function requestOnce(url, method) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        method, redirect: 'manual', signal: ctrl.signal,
        headers: { 'user-agent': 'ads-spy-tool-landing-check/1.0', accept: '*/*' },
      });
      // Trần byte: không bao giờ đọc body.
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* bỏ */ }
      return res;
    } finally { clearTimeout(timer); }
  }

  /** Trả {status:'alive'|'dead'|'unknown', http_status, final_url, reason?} — không throw. */
  async function check(rawUrl) {
    let current = String(rawUrl || '');
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const gate = await assertPublicUrl(current, dnsLookup);
      if (!gate.ok) {
        // DNS fail rõ ràng = dead; bị chặn SSRF = unknown (không kết luận trang chết).
        return { status: gate.reason === 'dns_fail' ? 'dead' : 'unknown', http_status: null, final_url: null, reason: gate.reason };
      }
      let res;
      try {
        res = await requestOnce(gate.url.toString(), 'HEAD');
        if (res.status === 405 || res.status === 501) res = await requestOnce(gate.url.toString(), 'GET');
      } catch (e) {
        const msg = String((e && (e.cause && e.cause.code)) || (e && e.code) || (e && e.message) || e);
        if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(msg)) {
          return { status: /EAI_AGAIN/.test(msg) ? 'unknown' : 'dead', http_status: null, final_url: gate.url.toString(), reason: msg.slice(0, 80) };
        }
        return { status: 'unknown', http_status: null, final_url: gate.url.toString(), reason: msg.slice(0, 80) };
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
        if (!loc) return { status: 'unknown', http_status: res.status, final_url: gate.url.toString() };
        if (hop === MAX_REDIRECTS) return { status: 'unknown', http_status: res.status, final_url: gate.url.toString(), reason: 'too_many_redirects' };
        current = new URL(loc, gate.url).toString(); // vòng sau kiểm SSRF lại từ đầu
        continue;
      }
      return { status: statusFromHttp(res.status), http_status: res.status, final_url: gate.url.toString() };
    }
    return { status: 'unknown', http_status: null, final_url: null, reason: 'too_many_redirects' };
  }

  /** Check nhiều URL với giới hạn đồng thời. Trả Map url -> kết quả. */
  async function checkMany(urls, concurrency = 3) {
    const uniq = [...new Set(urls.filter(Boolean))];
    const out = new Map();
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, uniq.length) }, async () => {
      while (i < uniq.length) {
        const u = uniq[i++];
        out.set(u, await check(u));
      }
    }));
    return out;
  }

  return { check, checkMany };
}

module.exports = { createLandingChecker, isBlockedIp, assertPublicUrl, urlHash, statusFromHttp, MAX_REDIRECTS };

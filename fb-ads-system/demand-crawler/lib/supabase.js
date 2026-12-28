'use strict';

/**
 * Supabase REST client tối thiểu cho demand crawler (Node >= 20, không deps).
 * Dùng service_role key phía server (scheduler/demand-sync/internal API);
 * tuyệt đối không đưa client/key này xuống máy crawler.
 *
 * Hai lớp API:
 *   - Thấp, tương thích phần còn lại của demand-crawler: get/post/patch
 *     nhận path đầy đủ kiểu '/rest/v1/crawl_jobs?select=*&limit=1'.
 *   - Cao, cho demand-sync/scheduler/queue: getRows/upsertRows/insertRows/
 *     patchRows/rpc nhận tên bảng + query string.
 */

class SupabaseError extends Error {
  constructor(message, { status = null, path = null } = {}) {
    super(message);
    this.name = 'SupabaseError';
    this.status = status;
    this.path = path;
  }
}

function chunkArray(values, size) {
  const out = [];
  const n = Math.max(1, Math.floor(size) || 1);
  for (let i = 0; i < values.length; i += n) out.push(values.slice(i, i + n));
  return out;
}

/**
 * Filter PostgREST `col=in.(a,b,c)`. Chỉ nhận giá trị an toàn
 * (uuid/chữ-số/gạch) để tránh vỡ cú pháp list; giá trị khác phải
 * được caller xử lý riêng thay vì lặng lẽ encode sai.
 */
function inFilter(column, values) {
  const list = [...new Set((values || []).map((v) => String(v)))];
  for (const v of list) {
    if (!/^[A-Za-z0-9_-]+$/.test(v)) {
      throw new Error(`inFilter: unsafe value for ${column}: ${JSON.stringify(v)}`);
    }
  }
  return `${column}=in.(${list.join(',')})`;
}

/** Ghép query string từ các mảnh đã encode sẵn (bỏ mảnh rỗng). */
function buildQuery(parts) {
  return (parts || []).filter(Boolean).join('&');
}

function createSupabaseClient({
  url,
  serviceRoleKey,
  key,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
} = {}) {
  const baseUrl = String(url || '').trim().replace(/\/+$/, '');
  const apiKey = String(serviceRoleKey || key || '').trim();
  if (!baseUrl) throw new Error('createSupabaseClient: missing url (SUPABASE_URL)');
  if (!apiKey) {
    throw new Error('createSupabaseClient: missing serviceRoleKey (SUPABASE_SERVICE_ROLE_KEY)');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('createSupabaseClient: fetch is not available (Node >= 20 required)');
  }

  async function request(method, path, { body, headers = {}, prefer } = {}) {
    const fullPath = path.startsWith('/') ? path : `/${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${fullPath}`, {
        method,
        headers: {
          apikey: apiKey,
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...(prefer ? { Prefer: prefer } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
        throw new SupabaseError(
          `Supabase ${method} ${fullPath} timed out after ${timeoutMs}ms`,
          { path: fullPath },
        );
      }
      throw new SupabaseError(
        `Supabase ${method} ${fullPath} failed: ${(err && err.message) || err}`,
        { path: fullPath },
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw new SupabaseError(
        `Supabase ${method} ${fullPath} -> HTTP ${res.status}: ${text.slice(0, 300)}`,
        { status: res.status, path: fullPath },
      );
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  // ---- Lớp thấp: path đầy đủ ---------------------------------------------
  const get = (path, options) => request('GET', path, options);
  const post = (path, body, options = {}) => request('POST', path, {
    ...options,
    body,
    prefer: options.prefer || (options.headers && options.headers.Prefer)
      || 'return=representation',
  });
  const patch = (path, body, options = {}) => request('PATCH', path, {
    ...options,
    body,
    prefer: options.prefer || (options.headers && options.headers.Prefer)
      || 'return=representation',
  });

  // ---- Lớp cao: theo bảng --------------------------------------------------
  function tablePath(table, query) {
    if (!/^[a-z][a-z0-9_]*$/.test(String(table || ''))) {
      throw new Error(`invalid table name: ${JSON.stringify(table)}`);
    }
    return `/rest/v1/${table}${query ? `?${query}` : ''}`;
  }

  async function getRows(table, query = '') {
    const rows = await get(tablePath(table, query));
    return Array.isArray(rows) ? rows : [];
  }

  /** Upsert theo onConflict (cột unique), trả rows sau khi ghi. */
  async function upsertRows(table, rows, { onConflict } = {}) {
    if (!rows || rows.length === 0) return [];
    const query = onConflict ? `on_conflict=${encodeURIComponent(onConflict)}` : '';
    const out = await post(tablePath(table, query), rows, {
      prefer: 'resolution=merge-duplicates,return=representation',
    });
    return Array.isArray(out) ? out : [];
  }

  /**
   * Insert thường; với ignoreDuplicates=true thì xung đột unique bị bỏ qua
   * (dùng cho enqueue fallback: job active trùng target không phải lỗi).
   */
  async function insertRows(table, rows, { onConflict, ignoreDuplicates = false } = {}) {
    if (!rows || rows.length === 0) return [];
    const query = onConflict ? `on_conflict=${encodeURIComponent(onConflict)}` : '';
    const out = await post(tablePath(table, query), rows, {
      prefer: ignoreDuplicates
        ? 'resolution=ignore-duplicates,return=representation'
        : 'return=representation',
    });
    return Array.isArray(out) ? out : [];
  }

  async function patchRows(table, query, patchBody) {
    if (!query) throw new Error('patchRows: query filter is required (no full-table patch)');
    const out = await patch(tablePath(table, query), patchBody);
    return Array.isArray(out) ? out : [];
  }

  /** Gọi RPC Postgres qua PostgREST: POST /rest/v1/rpc/<name>. */
  async function rpc(name, args = {}) {
    if (!/^[a-z][a-z0-9_]*$/.test(String(name || ''))) {
      throw new Error(`invalid rpc name: ${JSON.stringify(name)}`);
    }
    return post(`/rest/v1/rpc/${name}`, args);
  }

  return {
    request,
    get,
    post,
    patch,
    getRows,
    upsertRows,
    insertRows,
    patchRows,
    rpc,
  };
}

function createSupabaseClientFromEnv(env = process.env, options = {}) {
  return createSupabaseClient({
    url: env.SUPABASE_URL,
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
    ...options,
  });
}

module.exports = {
  SupabaseError,
  chunkArray,
  inFilter,
  buildQuery,
  createSupabaseClient,
  createSupabaseClientFromEnv,
};

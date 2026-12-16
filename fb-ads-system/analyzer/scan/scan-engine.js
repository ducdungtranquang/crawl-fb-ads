'use strict';
/**
 * scan-engine.js — Engine quét RIÊNG cho bộ quét. KHÔNG gọi /api/ads/search,
 * KHÔNG dùng các lớp text near/prefix của search chung (PR #80), KHÔNG fallback
 * regex Mongo. ES lỗi/chưa sẵn sàng => lỗi thật (503 SCAN_ENGINE_UNAVAILABLE /
 * 504 SCAN_TIMEOUT theo CONTRACT §5), không phải 0 kết quả.
 *
 * Luồng: ES match_phrase đúng cụm từng field + filter số học (ứng viên, trần
 * SCAN_CANDIDATE_CAP) -> fetch Mongo theo ID -> post-verify toàn bộ (text một
 * field, ngày/status/spend/reach/scaling/rank/ngành/nước, destination) ->
 * đếm lại duplicate theo duplicate_group_key -> dedupe product_key -> sort.
 *
 * deps tiêm tường minh: { esClient, index, adsCol, helpers, nowFn?, candidateCap? }
 * helpers từ searchApi: buildEsCountryCondition, countryMatchValues,
 * normalizeCountryCodes, refreshEsFullProbe, refreshSchemaProbe, getFreshness,
 * stripExpiredVideoThumbs, ACTIVE_WINDOW_MS, STALE_AD_MAX_AGE_MS, SEARCH_FIND_MAX_TIME_MS
 */
const {
  SCAN_CANDIDATE_CAP, SCAN_BATCH_SIZE, TEXT_FIELDS, PHYSICAL_EXCLUDED_INDUSTRIES, ScanError,
} = require('./scan-config');
const { verifyText, classifyDestination } = require('./scan-text');

const DAY_MS = 86400000;
const SPECIFIC = ['vn', 'th', 'kh', 'la', 'id'];

const SCAN_PROJECTION = {
  ad_archive_id: 1, ad_library_url: 1, page_name: 1, text: 1, headline: 1, description: 1,
  cta: 1, link: 1, thumbnail_r2: 1, countries_lower: 1, country_inferred: 1, industry: 1,
  creative_rank: 1, creative_kind: 1, is_group_rep: 1, duplicate_group_key: 1,
  duplicate_group_size: 1, duration_days: 1, start_date: 1, last_seen: 1, first_seen: 1,
  estimated_spend_usd: 1, estimated_reach: 1, scaling_score: 1, filter_signals: 1, analyzed_at: 1,
  score: 1, trending_score: 1, estimated_spend: 1, domain: 1, domain_lower: 1,
  page_name_lower: 1, image_keys: 1, video_keys: 1, page_ads_count: 1, domain_ads_count: 1,
};

const SIGNAL_FIELDS = {
  new: 'is_new_ad', weekly_winner: 'is_weekly_winner', ready_to_scale: 'is_ready_to_scale',
};
const ES_SORT_FIELDS = {
  duplicates: 'duplicate_group_size', spend: 'estimated_spend_usd', reach: 'estimated_reach',
  score: 'score', trending: 'trending_score', scaling: 'scaling_score',
  last_seen: 'last_seen', start_date: 'start_date', run_days: 'duration_days',
};

function esTimeoutMs(env = process.env) {
  const n = Number(env.ES_SEARCH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 10000;
}

function phraseClause(keyword) {
  const kw = String(keyword).normalize('NFC').trim();
  return {
    bool: {
      should: TEXT_FIELDS.map((f) => ({ match_phrase: { [f]: { query: kw, slop: 0 } } })),
      minimum_should_match: 1,
    },
  };
}

function rangeClause(field, bounds) {
  const r = {};
  for (const [k, v] of Object.entries(bounds)) if (v !== undefined && v !== null) r[k] = v;
  return Object.keys(r).length ? { range: { [field]: r } } : null;
}

function excludedIndustries(criteria) {
  if (!criteria.physical_only) return [];
  return PHYSICAL_EXCLUDED_INDUSTRIES.filter((i) => !criteria.industries.includes(i));
}
function allowedRanks(criteria) {
  if (criteria.product_only) return [0];
  // physical_only: 0/1. Tắt: vẫn chặn 3 gambling / 4 spam.
  return criteria.physical_only ? [0, 1] : [0, 1, 2];
}

function domainClause(d) {
  return { bool: { should: [
    { term: { domain_lower: d } },
    { term: { domain_suffixes: d } },
  ], minimum_should_match: 1 } };
}
function anyClause(clauses) {
  return clauses.length === 1 ? clauses[0]
    : { bool: { should: clauses, minimum_should_match: 1 } };
}
function scanEsSort(criteria) {
  const sortBy = criteria.sort_by || 'duplicates';
  const order = criteria.sort_order || 'desc';
  if (sortBy === 'duplicates' && order === 'desc') {
    // Giu NGUYEN sort ban dau cho bo cu.
    return [
      { duplicate_group_size: { order: 'desc', missing: '_last' } },
      { start_date: { order: 'desc', missing: '_last' } },
      { ad_archive_id: { order: 'asc' } },
    ];
  }
  const field = ES_SORT_FIELDS[sortBy] || ES_SORT_FIELDS.duplicates;
  const sort = [{ [field]: { order, missing: '_last' } }];
  if (field !== 'duplicate_group_size') sort.push({ duplicate_group_size: { order: 'desc', missing: '_last' } });
  sort.push({ last_seen: { order: 'desc', missing: '_last' } }, { ad_archive_id: { order: 'asc' } });
  return sort;
}

/** Query ES ứng viên. now/industryField/schema truyền vào để test xác định. */
function buildScanEsQuery(criteria, { now, industryField, schema, helpers }) {
  const filters = [];
  const mustNot = [];
  const push = (c) => { if (c) filters.push(c); };

  push({ range: { last_seen: { gte: now - helpers.STALE_AD_MAX_AGE_MS } } }); // tươi 45d, cứng
  if (criteria.status === 'active') push({ range: { last_seen: { gte: now - helpers.ACTIVE_WINDOW_MS } } });
  if (criteria.status === 'paused') push({ range: { last_seen: { lt: now - helpers.ACTIVE_WINDOW_MS } } });
  push({ term: { is_group_rep: true } });
  push({ terms: { creative_rank: allowedRanks(criteria) } });
  push(rangeClause('duplicate_group_size', { gte: criteria.min_duplicate, lte: criteria.max_duplicate }));
  push(rangeClause('duration_days', { gte: criteria.run_days_min, lte: criteria.run_days_max }));
  push(rangeClause('estimated_spend_usd', { gte: criteria.min_spend_usd, lte: criteria.max_spend_usd }));
  push(rangeClause('estimated_reach', { gte: criteria.min_reach, lte: criteria.max_reach }));
  push(rangeClause('scaling_score', { gte: criteria.min_scaling, lte: criteria.max_scaling }));
  push(rangeClause('score', { gte: criteria.min_score, lte: criteria.max_score }));
  push(rangeClause('trending_score', { gte: criteria.min_trending, lte: criteria.max_trending }));
  if (criteria.last_seen_age_days_min != null || criteria.last_seen_age_days_max != null) {
    push(rangeClause('last_seen', {
      gte: criteria.last_seen_age_days_max == null ? null : now - criteria.last_seen_age_days_max * DAY_MS,
      lte: criteria.last_seen_age_days_min == null ? null : now - criteria.last_seen_age_days_min * DAY_MS,
    }));
  }
  if (criteria.ad_age_days_min != null || criteria.ad_age_days_max != null) {
    const r = { format: 'epoch_second' };
    if (criteria.ad_age_days_max != null) r.gte = Math.floor((now - criteria.ad_age_days_max * DAY_MS) / 1000);
    if (criteria.ad_age_days_min != null) r.lte = Math.floor((now - criteria.ad_age_days_min * DAY_MS) / 1000);
    push({ range: { start_date: r } });
  }
  if (criteria.spend_tiers && criteria.spend_tiers.length) {
    push({ terms: { estimated_spend: criteria.spend_tiers } });
  }
  if (criteria.require_real_thumbnail) push({ term: { has_real_thumbnail: true } });
  if (criteria.require_country_label) push({ term: { country_inferred: false } });
  if (criteria.signals && criteria.signals.length) {
    const clauses = criteria.signals.map((s) => ({ term: { ['filter_signals.' + SIGNAL_FIELDS[s]]: true } }));
    if (criteria.signal_mode === 'all') clauses.forEach(push);
    else push(anyClause(clauses));
  }
  if (criteria.include_pages && criteria.include_pages.length) {
    push({ terms: { page_name_lower: criteria.include_pages } });
  }
  if (criteria.exclude_pages && criteria.exclude_pages.length) {
    mustNot.push({ terms: { page_name_lower: criteria.exclude_pages } });
  }
  if (criteria.include_domains && criteria.include_domains.length) {
    push(anyClause(criteria.include_domains.map(domainClause)));
  }
  if (criteria.exclude_domains && criteria.exclude_domains.length) {
    mustNot.push(anyClause(criteria.exclude_domains.map(domainClause)));
  }
  if (criteria.countries.length) {
    // Tái dùng chuẩn hóa bí danh + OTHER của searchApi, không hardcode mã.
    push(helpers.buildEsCountryCondition(criteria.countries.join(','), schema));
  }
  if (criteria.industries.length) push({ terms: { [industryField]: criteria.industries } });
  const exclInd = [...new Set([...excludedIndustries(criteria), ...(criteria.exclude_industries || [])])];
  if (exclInd.length) mustNot.push({ terms: { [industryField]: exclInd } });
  for (const ex of criteria.exclude_keywords) mustNot.push(phraseClause(ex));

  const kwClauses = criteria.keywords.map(phraseClause);
  const textQuery = criteria.keyword_mode === 'all'
    ? { bool: { must: kwClauses } }
    : { bool: { should: kwClauses, minimum_should_match: 1 } };

  return {
    query: { bool: { must: [textQuery], filter: filters, ...(mustNot.length ? { must_not: mustNot } : {}) } },
    sort: scanEsSort(criteria),
    _source: ['ad_archive_id'],
    track_total_hits: true,
  };
}

// ---------------------------------------------------------------------------
// Post-verify Mongo doc (ES có thể stale: doc đổi sau FULL, size thiếu/thừa…)
// ---------------------------------------------------------------------------
function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }

function countryMatches(doc, countries, helpers) {
  if (!countries.length) return true;
  const have = new Set((Array.isArray(doc.countries_lower) ? doc.countries_lower : [])
    .map((c) => String(c).toLowerCase()));
  for (const c of countries) {
    if (c === 'OTHER') {
      const flag = doc.filter_signals && typeof doc.filter_signals.is_other === 'boolean'
        ? doc.filter_signals.is_other
        : !SPECIFIC.some((s) => helpers.countryMatchValues(s).some((v) => have.has(v)));
      if (flag) return true;
    } else if (helpers.countryMatchValues(c.toLowerCase()).some((v) => have.has(v))) {
      return true;
    }
  }
  return false;
}

function mediaTypeOf(doc) {
  if (Array.isArray(doc.video_keys) && doc.video_keys.length) return 'video';
  if (Array.isArray(doc.image_keys) && doc.image_keys.length) return 'image';
  return 'unknown';
}
function hasRealThumbnail(doc) {
  return typeof doc.thumbnail_r2 === 'string' && doc.thumbnail_r2 !== '' && !/\.mp4/i.test(doc.thumbnail_r2);
}
function startDateMs(v) {
  const n = num(v);
  if (n == null || n <= 0) return null;
  return n > 1e12 ? n : n * 1000;
}
function domainMatches(doc, domains) {
  const d = String(doc.domain_lower || doc.domain || '').trim().toLowerCase().replace(/^www\./, '');
  return !!d && domains.some((x) => d === x || d.endsWith('.' + x));
}
function signalsOf(doc) {
  const f = doc.filter_signals || {};
  return {
    new: f.is_new_ad === true,
    weekly_winner: f.is_weekly_winner === true,
    ready_to_scale: f.is_ready_to_scale === true,
  };
}

/** Verify mọi điều kiện trừ duplicate (đếm lại riêng) và text (verifyText). */
function verifyDoc(doc, criteria, now, helpers) {
  if (!doc || doc.is_group_rep !== true) return false;
  const lastSeen = num(doc.last_seen);
  if (lastSeen == null || lastSeen < now - helpers.STALE_AD_MAX_AGE_MS) return false;
  const active = lastSeen >= now - helpers.ACTIVE_WINDOW_MS;
  if (criteria.status === 'active' && !active) return false;
  if (criteria.status === 'paused' && active) return false;
  if (!allowedRanks(criteria).includes(doc.creative_rank)) return false;
  if (criteria.industries.length && !criteria.industries.includes(doc.industry)) return false;
  if (excludedIndustries(criteria).includes(doc.industry)) return false;
  if ((criteria.exclude_industries || []).includes(doc.industry)) return false;
  if (!countryMatches(doc, criteria.countries, helpers)) return false;

  const check = (value, min, max) => {
    if (min == null && max == null) return true;
    const v = num(value);
    if (v == null) return false; // có ngưỡng mà thiếu field => không đạt (như range ES)
    if (min != null && v < min) return false;
    if (max != null && v > max) return false;
    return true;
  };
  if (!check(doc.duration_days, criteria.run_days_min, criteria.run_days_max)) return false;
  if (!check(doc.estimated_spend_usd, criteria.min_spend_usd, criteria.max_spend_usd ?? null)) return false;
  if (!check(doc.estimated_reach, criteria.min_reach, criteria.max_reach ?? null)) return false;
  if (!check(doc.scaling_score, criteria.min_scaling, criteria.max_scaling ?? null)) return false;
  if (!check(doc.score, criteria.min_score ?? null, criteria.max_score ?? null)) return false;
  if (!check(doc.trending_score, criteria.min_trending ?? null, criteria.max_trending ?? null)) return false;
  // Chi Mongo, nhung chi tren ung vien trong tran 1000; truncated van bao ro.
  if (!check(doc.page_ads_count, criteria.page_ads_min ?? null, criteria.page_ads_max ?? null)) return false;
  if (!check(doc.domain_ads_count, criteria.domain_ads_min ?? null, criteria.domain_ads_max ?? null)) return false;
  if (!check((now - lastSeen) / DAY_MS, criteria.last_seen_age_days_min ?? null, criteria.last_seen_age_days_max ?? null)) return false;
  if (criteria.ad_age_days_min != null || criteria.ad_age_days_max != null) {
    const started = startDateMs(doc.start_date);
    if (started == null || !check((now - started) / DAY_MS, criteria.ad_age_days_min ?? null, criteria.ad_age_days_max ?? null)) return false;
  }
  if (criteria.spend_tiers && criteria.spend_tiers.length && !criteria.spend_tiers.includes(doc.estimated_spend)) return false;
  if (criteria.require_real_thumbnail && !hasRealThumbnail(doc)) return false;
  if (criteria.require_country_label && doc.country_inferred !== false) return false;
  if (criteria.media_type && mediaTypeOf(doc) !== criteria.media_type) return false;
  if (criteria.signals && criteria.signals.length) {
    const flags = signalsOf(doc);
    const ok = criteria.signal_mode === 'all'
      ? criteria.signals.every((s) => flags[s])
      : criteria.signals.some((s) => flags[s]);
    if (!ok) return false;
  }
  const pageLower = String(doc.page_name_lower || doc.page_name || '').trim().toLowerCase();
  if (criteria.include_pages && criteria.include_pages.length && !criteria.include_pages.includes(pageLower)) return false;
  if (criteria.exclude_pages && criteria.exclude_pages.includes(pageLower)) return false;
  if (criteria.include_domains && criteria.include_domains.length && !domainMatches(doc, criteria.include_domains)) return false;
  if (criteria.exclude_domains && domainMatches(doc, criteria.exclude_domains)) return false;
  return true;
}

function isoFromMs(v) {
  const n = num(v);
  return n == null ? null : new Date(n).toISOString();
}
function isoFromStartDate(v) {
  const n = startDateMs(v);
  return n == null ? null : new Date(n).toISOString();
}
function ageDays(now, ms) {
  return ms == null ? null : Math.max(0, Math.round(((now - ms) / DAY_MS) * 10) / 10);
}

function toResultItem(doc, textHit, duplicateCount, destination, now, helpers) {
  const id = String(doc.ad_archive_id);
  const key = typeof doc.duplicate_group_key === 'string' && doc.duplicate_group_key
    ? doc.duplicate_group_key : null;
  const countries = helpers.normalizeCountryCodes(
    (Array.isArray(doc.countries_lower) ? doc.countries_lower : []).join(',')
  ).filter((c) => c !== 'other').map((c) => c.toUpperCase());
  return {
    product_key: key || `ad:${id}`,
    ad_archive_id: id,
    duplicate_group_key: key,
    page_name: typeof doc.page_name === 'string' ? doc.page_name : null,
    text: typeof doc.text === 'string' ? doc.text : null,
    headline: typeof doc.headline === 'string' ? doc.headline : null,
    description: typeof doc.description === 'string' ? doc.description : null,
    thumbnail_r2: typeof doc.thumbnail_r2 === 'string' ? doc.thumbnail_r2 : null,
    countries,
    industry: typeof doc.industry === 'string' ? doc.industry : null,
    duplicate_count: duplicateCount,
    duration_days: num(doc.duration_days),
    start_date: isoFromStartDate(doc.start_date),
    last_seen: isoFromMs(doc.last_seen),
    status: num(doc.last_seen) >= now - helpers.ACTIVE_WINDOW_MS ? 'active' : 'paused',
    destination,
    landing_status: 'not_checked',
    landing_url: typeof doc.link === 'string' && /^https?:\/\//i.test(doc.link.trim()) ? doc.link.trim() : null,
    // Nguyên văn từ kho; thiếu thì null (CONTRACT §6.3/§10, UI không tự dựng).
    ad_library_url: typeof doc.ad_library_url === 'string' && doc.ad_library_url ? doc.ad_library_url : null,
    estimated_spend_usd: num(doc.estimated_spend_usd),
    estimated_reach: num(doc.estimated_reach),
    scaling_score: num(doc.scaling_score),
    score: num(doc.score),
    trending_score: num(doc.trending_score),
    spend_tier: typeof doc.estimated_spend === 'string' ? doc.estimated_spend : null,
    media_type: mediaTypeOf(doc),
    has_real_thumbnail: hasRealThumbnail(doc),
    domain: typeof doc.domain_lower === 'string' && doc.domain_lower ? doc.domain_lower
      : (typeof doc.domain === 'string' && doc.domain ? doc.domain : null),
    page_ads_count: num(doc.page_ads_count),
    domain_ads_count: num(doc.domain_ads_count),
    creative_kind: typeof doc.creative_kind === 'string' ? doc.creative_kind : null,
    creative_rank: num(doc.creative_rank),
    country_inferred: typeof doc.country_inferred === 'boolean' ? doc.country_inferred : null,
    signals: signalsOf(doc),
    last_seen_age_days: ageDays(now, num(doc.last_seen)),
    ad_age_days: ageDays(now, startDateMs(doc.start_date)),
    matched_keywords: textHit.matched_keywords,
    matched_field: textHit.matched_field,
    matched_snippet: textHit.matched_snippet,
  };
}

async function fetchDocsByIds(adsCol, ids, helpers) {
  if (!ids.length) return [];
  const runFetch = (useHint) => {
    const cursor = adsCol.find({ ad_archive_id: { $in: ids } })
      .project(SCAN_PROJECTION).maxTimeMS(helpers.SEARCH_FIND_MAX_TIME_MS || 20000);
    if (useHint && typeof cursor.hint === 'function') cursor.hint('ad_archive_id_unique');
    return cursor.toArray();
  };
  let docs;
  try { docs = await runFetch(true); } catch (e) {
    if (/maxTimeMS|timeout/i.test(String(e && e.message))) throw e;
    docs = await runFetch(false);
  }
  const byId = new Map();
  for (const d of docs) if (d.ad_archive_id != null && !byId.has(String(d.ad_archive_id))) byId.set(String(d.ad_archive_id), d);
  return ids.map((id) => byId.get(id)).filter(Boolean); // giữ thứ tự ES, bỏ ID stale
}

async function recountDuplicates(adsCol, keys, helpers) {
  const counts = new Map();
  const uniq = [...new Set(keys.filter(Boolean))];
  if (!uniq.length) return counts;
  const rows = await adsCol.aggregate([
    { $match: { duplicate_group_key: { $in: uniq } } },
    { $group: { _id: '$duplicate_group_key', n: { $sum: 1 } } },
  ], { maxTimeMS: helpers.SEARCH_FIND_MAX_TIME_MS || 20000 }).toArray();
  for (const r of rows) counts.set(r._id, r.n);
  return counts;
}

/** Hai mốc dữ liệu: giờ FULL (max analyzed_at, qua cache freshness) + max(last_seen). */
async function getDataMarks(adsCol, helpers, now) {
  let analyzedAt = null;
  let lastSeenMax = null;
  try {
    const fresh = await helpers.getFreshness(adsCol, now);
    analyzedAt = fresh && typeof fresh.last_updated_at === 'number' ? fresh.last_updated_at : null;
  } catch { /* mốc không rõ thì null, không bịa */ }
  try {
    const rows = await adsCol.find({}, { projection: { last_seen: 1 } })
      .sort({ last_seen: -1 }).limit(1).maxTimeMS(5000).toArray();
    lastSeenMax = rows && rows[0] && typeof rows[0].last_seen === 'number' ? rows[0].last_seen : null;
  } catch { /* như trên */ }
  return {
    analyzed_at: analyzedAt == null ? null : new Date(analyzedAt).toISOString(),
    last_seen_max: lastSeenMax == null ? null : new Date(lastSeenMax).toISOString(),
  };
}

function compareResults(a, b, criteria) {
  const sortBy = criteria.sort_by || 'duplicates';
  const order = criteria.sort_order || 'desc';
  const value = (x) => ({
    duplicates: x.duplicate_count, spend: x.estimated_spend_usd, reach: x.estimated_reach,
    score: x.score, trending: x.trending_score, scaling: x.scaling_score,
    last_seen: x.last_seen ? Date.parse(x.last_seen) : null,
    start_date: x.start_date ? Date.parse(x.start_date) : null,
    run_days: x.duration_days,
  }[sortBy]);
  const av = value(a); const bv = value(b);
  if (av == null && bv != null) return 1; // thieu so lieu luon cuoi, ca asc lan desc
  if (av != null && bv == null) return -1;
  if (av != null && bv != null && av !== bv) return order === 'asc' ? av - bv : bv - av;
  return b.duplicate_count - a.duplicate_count
    || String(b.last_seen || '').localeCompare(String(a.last_seen || ''))
    || a.ad_archive_id.localeCompare(b.ad_archive_id);
}

function createScanEngine({ esClient, index, adsCol, helpers, nowFn = Date.now, candidateCap, env = process.env }) {
  const cap = candidateCap || SCAN_CANDIDATE_CAP; // 1000 mọi gói (CONTRACT §7); candidateCap chỉ để test

  async function run(criteria, { resultLimit }) {
    const now = nowFn(); // MỘT mốc now cho cả lần quét
    const probe = await helpers.refreshEsFullProbe(esClient, index);
    if (!probe || !probe.ready) {
      console.warn('[Scan] ES chưa sẵn sàng:', (probe && probe.reason) || 'unknown');
      throw new ScanError(503, 'SCAN_ENGINE_UNAVAILABLE', 'Dữ liệu tìm kiếm chưa sẵn sàng, thử lại sau.');
    }
    const schema = await helpers.refreshSchemaProbe(adsCol);
    const built = buildScanEsQuery(criteria, { now, industryField: probe.industryField, schema, helpers });
    const timeoutMs = esTimeoutMs(env);
    const startedAt = Date.now();
    const overallMs = Number(env.SCAN_TIMEOUT_MS) > 0 ? Number(env.SCAN_TIMEOUT_MS) : 30000;

    const byProduct = new Map();
    let examined = 0;
    let esTotal = 0;
    let from = 0;
    while (examined < cap) {
      if (Date.now() - startedAt > overallMs) {
        throw new ScanError(504, 'SCAN_TIMEOUT', 'Quét quá lâu, thử lại hoặc thu hẹp tiêu chí.');
      }
      const size = Math.min(SCAN_BATCH_SIZE, cap - examined);
      let resp;
      try {
        resp = await esClient.search(
          { index, timeout: `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`, from, size, ...built },
          { requestTimeout: timeoutMs + 2000, maxRetries: 0 }
        );
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/timeout|timed out/i.test(msg)) throw new ScanError(504, 'SCAN_TIMEOUT', 'Dữ liệu tìm kiếm phản hồi quá lâu, thử lại sau.');
        console.warn('[Scan] ES lỗi:', msg.slice(0, 200));
        throw new ScanError(503, 'SCAN_ENGINE_UNAVAILABLE', 'Dữ liệu tìm kiếm đang lỗi, thử lại sau.');
      }
      const hits = (resp.hits && resp.hits.hits) || [];
      esTotal = typeof resp.hits?.total === 'number' ? resp.hits.total : (resp.hits?.total?.value ?? hits.length);
      if (!hits.length) break;
      examined += hits.length;
      from += hits.length;

      const ids = hits.map((h) => String((h._source && h._source.ad_archive_id) || h._id)).filter(Boolean);
      const docs = await fetchDocsByIds(adsCol, ids, helpers);
      if (helpers.stripExpiredVideoThumbs) helpers.stripExpiredVideoThumbs(docs);

      const pending = [];
      for (const doc of docs) {
        if (!verifyDoc(doc, criteria, now, helpers)) continue;
        const textHit = verifyText(doc, criteria);
        if (!textHit) continue;
        const destination = classifyDestination(doc);
        if (criteria.destination !== 'all' && destination !== criteria.destination) continue;
        pending.push({ doc, textHit, destination });
      }
      const counts = await recountDuplicates(adsCol, pending.map((p) => p.doc.duplicate_group_key), helpers);
      for (const p of pending) {
        const key = typeof p.doc.duplicate_group_key === 'string' && p.doc.duplicate_group_key
          ? p.doc.duplicate_group_key : null;
        const dup = key ? (counts.get(key) || 0) : 1;
        if (dup < criteria.min_duplicate) continue; // lọc LẠI theo số đếm thật
        if (criteria.max_duplicate != null && dup > criteria.max_duplicate) continue;
        const item = toResultItem(p.doc, p.textHit, dup, p.destination, now, helpers);
        const prev = byProduct.get(item.product_key);
        if (!prev || String(item.last_seen) > String(prev.last_seen)) byProduct.set(item.product_key, item);
      }
      if (from >= esTotal) break;
    }

    // CONTRACT §7: chạm trần ứng viên HOẶC kết quả đã verify vượt results_per_run.
    const truncatedCandidates = esTotal > examined;
    const results = [...byProduct.values()].sort((a, b) => compareResults(a, b, criteria));
    return {
      results: resultLimit ? results.slice(0, resultLimit) : results,
      verified_count: results.length,
      candidate_count: examined,
      es_total: esTotal,
      truncated: truncatedCandidates || (resultLimit ? results.length > resultLimit : false),
      now,
    };
  }

  return { run, getDataMarks: () => getDataMarks(adsCol, helpers, nowFn()) };
}

module.exports = {
  createScanEngine, buildScanEsQuery, verifyDoc, toResultItem, getDataMarks,
  compareResults, mediaTypeOf, signalsOf,
  SCAN_PROJECTION, DAY_MS,
};

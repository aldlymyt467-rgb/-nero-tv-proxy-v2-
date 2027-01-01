// NERO TV — Standalone CamAnime Developer API Proxy (Single File, Zero Dependencies)
// Requires Node.js 20+ (uses built-in node:http and global fetch).
// Run: node server.mjs
// Required env var on host (NEVER in frontend/Android): CAMANIME_API_KEY
// Optional env vars: PORT (default 3000), CAMANIME_BASE_URL, CAMANIME_DAILY_LIMIT (default 1000),
//                    CAMANIME_COMMERCIAL_APPROVED (default false), ALLOWED_ORIGINS (comma-separated)
// Documented upstream endpoint ONLY: GET /api/v1/stream/:animeId/:ep

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Optional: load local .env file if present without overriding existing host env vars
try {
  const envText = readFileSync(resolve(process.cwd(), '.env'), 'utf8');
  for (const rawLine of envText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
} catch {
  // No .env file present — rely on hosting environment variables
}

const DEFAULT_CAMANIME_BASE_URL = 'https://camanjme.camanime.workers.dev';
const PORT = Math.max(1, Number(process.env.PORT || 3000));
const DEFAULT_DAILY_LIMIT = 1000;
const MAX_CACHE_ENTRIES = 500;
const STREAM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const UPSTREAM_TIMEOUT_MS = 12000;
const STARTED_AT = Date.now();

const apiCache = new Map();
let quotaDateUtc = new Date().toISOString().slice(0, 10);
let dailyUsed = 0;

function getDailyLimit() {
  const n = Number(process.env.CAMANIME_DAILY_LIMIT);
  if (Number.isFinite(n) && n >= 1 && n <= 1000000) {
    return Math.floor(n);
  }
  return DEFAULT_DAILY_LIMIT;
}

function isCommercialApproved() {
  return String(process.env.CAMANIME_COMMERCIAL_APPROVED || '').trim().toLowerCase() === 'true';
}

function getCamAnimeBaseUrl() {
  const raw = String(process.env.CAMANIME_BASE_URL || DEFAULT_CAMANIME_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  if (!raw) return DEFAULT_CAMANIME_BASE_URL;
  try {
    const parsed = new URL(raw);
    const isHttps = parsed.protocol === 'https:';
    const isLocalDev =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (!isHttps && !isLocalDev) return DEFAULT_CAMANIME_BASE_URL;
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return DEFAULT_CAMANIME_BASE_URL;
  }
}

function resetQuotaIfNewUtcDay() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== quotaDateUtc) {
    quotaDateUtc = today;
    dailyUsed = 0;
  }
}

function getQuotaSnapshot() {
  resetQuotaIfNewUtcDay();
  const dailyLimit = getDailyLimit();
  return {
    dailyUsed,
    dailyLimit,
    remainingToday: Math.max(0, dailyLimit - dailyUsed),
  };
}

function getApiKey() {
  return String(process.env.CAMANIME_API_KEY || '').trim();
}

function pruneExpiredCache() {
  const now = Date.now();
  for (const [k, v] of apiCache.entries()) {
    if (v.expiresAt <= now) {
      apiCache.delete(k);
    }
  }
  if (apiCache.size > MAX_CACHE_ENTRIES) {
    const excess = apiCache.size - MAX_CACHE_ENTRIES;
    const keys = apiCache.keys();
    for (let i = 0; i < excess; i++) {
      const next = keys.next();
      if (next.done) break;
      apiCache.delete(next.value);
    }
  }
}

function readCache(key) {
  const entry = apiCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    apiCache.delete(key);
    return null;
  }
  return entry;
}

function writeCache(key, data, ttlMs) {
  pruneExpiredCache();
  apiCache.set(key, {
    data,
    cachedAt: Date.now(),
    expiresAt: Date.now() + ttlMs,
  });
}

function syncUpstreamUsage(parsed) {
  if (!parsed || typeof parsed !== 'object') return;
  const usage = parsed.usage;
  if (!usage || typeof usage !== 'object') return;
  const callsToday = Number(usage.calls_today);
  if (Number.isFinite(callsToday) && callsToday >= 0) {
    dailyUsed = Math.max(dailyUsed, Math.floor(callsToday));
  }
}

function normalizeOrigin(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

function getAllowedOrigins() {
  const origins = new Set();
  const rawList = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((x) => normalizeOrigin(x))
    .filter(Boolean);
  for (const o of rawList) origins.add(o);

  const appUrlOrigin = normalizeOrigin(process.env.APP_URL || '');
  if (appUrlOrigin) origins.add(appUrlOrigin);

  origins.add('https://ais-dev-7ee3kz42wxmqqliwptm2oh-1005560954001.europe-west2.run.app');
  origins.add('https://ais-pre-7ee3kz42wxmqqliwptm2oh-1005560954001.europe-west2.run.app');
  origins.add('http://localhost:3000');
  origins.add('http://localhost:5173');
  origins.add('http://127.0.0.1:3000');
  origins.add('http://127.0.0.1:5173');
  return origins;
}

function sanitizePositiveIdParam(value, maxVal) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1 || n > maxVal) return null;
  return String(n);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

async function callCamAnimeStreamUpstream(animeId, ep) {
  const cacheKey = `stream:${animeId}:${ep}`;
  const cached = readCache(cacheKey);
  if (cached) {
    return { ok: true, status: 200, cached: true, data: cached.data };
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      cached: false,
      error:
        'مفتاح CAMANIME_API_KEY غير مضبوط على السيرفر بعد. أضفه في متغيرات بيئة الاستضافة (Environment Variables) ثم أعد تشغيل الخدمة.',
    };
  }

  resetQuotaIfNewUtcDay();
  const limit = getDailyLimit();
  if (dailyUsed >= limit) {
    return {
      ok: false,
      status: 429,
      cached: false,
      error: `تم الوصول إلى الحد اليومي المحفوظ (${dailyUsed}/${limit} طلب اليوم بتوقيت UTC). ستتجدد الحصة عند 00:00 UTC.`,
    };
  }

  const baseUrl = getCamAnimeBaseUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const res = await fetch(
      `${baseUrl}/api/v1/stream/${encodeURIComponent(animeId)}/${encodeURIComponent(ep)}`,
      {
        method: 'GET',
        headers: {
          'x-api-key': apiKey,
          Accept: 'application/json',
        },
        signal: controller.signal,
      }
    );

    dailyUsed += 1;

    if (res.status === 429) {
      return {
        ok: false,
        status: 429,
        cached: false,
        retryAfter: res.headers.get('retry-after'),
        error: 'تم تجاوز حد طلبات CamAnime API (HTTP 429). حاول بعد انتهاء مهلة الانتظار.',
      };
    }

    if (res.status === 404) {
      return {
        ok: false,
        status: 404,
        cached: false,
        error: 'لا يتوفر ملف بث لهذه الحلقة لدى مزوّد CamAnime حالياً (HTTP 404).',
      };
    }

    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      let upstreamDetail = '';
      if (parsed && typeof parsed === 'object') {
        const rawMsg =
          typeof parsed.message === 'string'
            ? parsed.message
            : typeof parsed.error === 'string'
            ? parsed.error
            : typeof parsed.detail === 'string'
            ? parsed.detail
            : '';
        upstreamDetail = rawMsg.replace(/\s+/g, ' ').trim().slice(0, 200);
      }
      return {
        ok: false,
        status: res.status,
        cached: false,
        error: upstreamDetail
          ? `استجاب خادم CamAnime برمز HTTP ${res.status}: ${upstreamDetail}`
          : `استجاب خادم CamAnime برمز HTTP ${res.status}.`,
      };
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        ok: false,
        status: 502,
        cached: false,
        error: 'استجاب خادم CamAnime ببيانات غير صالحة (ليست JSON).',
      };
    }

    syncUpstreamUsage(parsed);
    writeCache(cacheKey, parsed, STREAM_TTL_MS);
    return { ok: true, status: 200, cached: false, data: parsed };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      cached: false,
      error: isTimeout
        ? 'انتهت مهلة الاتصال بـ CamAnime API.'
        : 'تعذر الاتصال بخادم CamAnime API.',
    };
  } finally {
    clearTimeout(timer);
  }
}

const server = http.createServer(async (req, res) => {
  const method = (req.method || 'GET').toUpperCase();
  let url;
  try {
    url = new URL(req.url || '/', `http://localhost:${PORT}`);
  } catch {
    sendJson(res, 400, { ok: false, error: 'رابط غير صالح.' });
    return;
  }

  const pathname = url.pathname;
  const corsHeaders = {};

  // Strict CORS allowlist for /api/* (never wildcard *)
  if (pathname.startsWith('/api/')) {
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.trim()) {
      const normalized = normalizeOrigin(originHeader);
      const allowed = getAllowedOrigins();
      if (!normalized || !allowed.has(normalized)) {
        sendJson(res, 403, {
          ok: false,
          error: 'النطاق (Origin) غير مصرح له بالاتصال بهذا السيرفر. أضفه في ALLOWED_ORIGINS.',
        });
        return;
      }
      corsHeaders['Access-Control-Allow-Origin'] = normalized;
      corsHeaders['Vary'] = 'Origin';
      corsHeaders['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
      corsHeaders['Access-Control-Allow-Headers'] = 'Content-Type, Accept';
    }
    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }
  }

  // Health check for hosting providers & frontend checks
  if (method === 'GET' && (pathname === '/health' || pathname === '/api/camanime/health')) {
    sendJson(
      res,
      200,
      {
        ok: true,
        service: 'nero-tv-camanime-proxy',
        uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      },
      pathname.startsWith('/api/') ? corsHeaders : {}
    );
    return;
  }

  // 1. Proxy status (never exposes API key)
  if (method === 'GET' && pathname === '/api/camanime/status') {
    const quota = getQuotaSnapshot();
    pruneExpiredCache();
    sendJson(
      res,
      200,
      {
        service: 'nero-tv-camanime-proxy',
        configured: Boolean(getApiKey()),
        baseUrl: getCamAnimeBaseUrl(),
        provider: 'animeheaven',
        dailyUsed: quota.dailyUsed,
        dailyLimit: quota.dailyLimit,
        remainingToday: quota.remainingToday,
        resetDateUtc: quotaDateUtc,
        cacheEntries: apiCache.size,
        commercialApproved: isCommercialApproved(),
        uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      },
      corsHeaders
    );
    return;
  }

  // 2. Documented CamAnime endpoint ONLY: GET /api/camanime/stream/:animeId/:ep
  const streamMatch = pathname.match(/^\/api\/camanime\/stream\/([^/]+)\/([^/]+)$/);
  if (method === 'GET' && streamMatch) {
    let rawAnimeId = '';
    let rawEp = '';
    try {
      rawAnimeId = decodeURIComponent(streamMatch[1]);
      rawEp = decodeURIComponent(streamMatch[2]);
    } catch {
      sendJson(res, 400, { ok: false, error: 'ترميز الرابط غير صالح.' }, corsHeaders);
      return;
    }
    const animeId = sanitizePositiveIdParam(rawAnimeId, 999999999);
    const ep = sanitizePositiveIdParam(rawEp, 5000);
    if (!animeId || !ep) {
      sendJson(
        res,
        400,
        { ok: false, error: 'المعاملان animeId و ep يجب أن يكونا أرقاماً صحيحة موجبة.' },
        corsHeaders
      );
      return;
    }

    const result = await callCamAnimeStreamUpstream(animeId, ep);
    const quota = getQuotaSnapshot();
    if (!result.ok) {
      if (result.retryAfter) corsHeaders['Retry-After'] = result.retryAfter;
      sendJson(res, result.status, { ok: false, error: result.error, quota }, corsHeaders);
      return;
    }

    sendJson(
      res,
      200,
      {
        ok: true,
        cached: result.cached,
        commercialApproved: isCommercialApproved(),
        quota,
        data: result.data,
      },
      corsHeaders
    );
    return;
  }

  sendJson(res, 404, { ok: false, error: 'مسار غير موجود.' }, corsHeaders);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`NERO TV CamAnime proxy (single file) listening on http://0.0.0.0:${PORT}`);
});

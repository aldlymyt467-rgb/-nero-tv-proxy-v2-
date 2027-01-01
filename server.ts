import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';

const DEFAULT_CAMANIME_BASE_URL = 'https://camanjme.camanime.workers.dev';
const PORT = Math.max(1, Number(process.env.PORT || 3000));
const DEFAULT_DAILY_LIMIT = 1000;
const MAX_CACHE_ENTRIES = 500;
const STREAM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const UPSTREAM_TIMEOUT_MS = 12000;
const STARTED_AT = Date.now();

interface CacheEntry {
  data: unknown;
  expiresAt: number;
  cachedAt: number;
}

const apiCache = new Map<string, CacheEntry>();

let quotaDateUtc = new Date().toISOString().slice(0, 10);
let dailyUsed = 0;

function getDailyLimit(): number {
  const n = Number(process.env.CAMANIME_DAILY_LIMIT);
  if (Number.isFinite(n) && n >= 1 && n <= 1000000) {
    return Math.floor(n);
  }
  return DEFAULT_DAILY_LIMIT;
}

function isCommercialApproved(): boolean {
  return String(process.env.CAMANIME_COMMERCIAL_APPROVED || '').trim().toLowerCase() === 'true';
}

function getCamAnimeBaseUrl(): string {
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

function getApiKey(): string {
  return String(process.env.CAMANIME_API_KEY || '').trim();
}

function readCache(key: string): CacheEntry | null {
  const entry = apiCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    apiCache.delete(key);
    return null;
  }
  return entry;
}

function writeCache(key: string, data: unknown, ttlMs: number) {
  pruneExpiredCache();
  apiCache.set(key, {
    data,
    cachedAt: Date.now(),
    expiresAt: Date.now() + ttlMs,
  });
}

function syncUpstreamUsage(parsed: unknown) {
  if (!parsed || typeof parsed !== 'object') return;
  const usage = (parsed as Record<string, unknown>).usage;
  if (!usage || typeof usage !== 'object') return;
  const callsToday = Number((usage as Record<string, unknown>).calls_today);
  if (Number.isFinite(callsToday) && callsToday >= 0) {
    dailyUsed = Math.max(dailyUsed, Math.floor(callsToday));
  }
}

function normalizeOrigin(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

function getAllowedOrigins(): Set<string> {
  const origins = new Set<string>();
  const rawList = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((x) => normalizeOrigin(x))
    .filter(Boolean);
  rawList.forEach((o) => origins.add(o));

  const appUrlOrigin = normalizeOrigin(String(process.env.APP_URL || ''));
  if (appUrlOrigin) origins.add(appUrlOrigin);

  // Known NERO TV origins & safe local dev defaults (strict allowlist; never wildcard *)
  origins.add('https://ais-dev-7ee3kz42wxmqqliwptm2oh-1005560954001.europe-west2.run.app');
  origins.add('https://ais-pre-7ee3kz42wxmqqliwptm2oh-1005560954001.europe-west2.run.app');
  origins.add('http://localhost:3000');
  origins.add('http://localhost:5173');
  origins.add('http://127.0.0.1:3000');
  origins.add('http://127.0.0.1:5173');
  return origins;
}

function sanitizePositiveIdParam(value: unknown, maxVal: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1 || n > maxVal) return null;
  return String(n);
}

async function callCamAnimeStreamUpstream(
  animeId: string,
  ep: string
): Promise<{
  ok: boolean;
  status: number;
  cached: boolean;
  data?: unknown;
  error?: string;
  retryAfter?: string | null;
}> {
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
  const upstreamUrl = `${baseUrl}/api/v1/stream/${encodeURIComponent(animeId)}/${encodeURIComponent(ep)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const res = await fetch(upstreamUrl, {
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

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
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      let upstreamDetail = '';
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const rawMsg =
          typeof obj.message === 'string'
            ? obj.message
            : typeof obj.error === 'string'
            ? obj.error
            : typeof obj.detail === 'string'
            ? obj.detail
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

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));

// Strict CORS allowlist (never uses wildcard *)
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  const originHeader = req.headers.origin;
  const allowed = getAllowedOrigins();
  if (typeof originHeader === 'string' && originHeader.trim()) {
    const normalized = normalizeOrigin(originHeader);
    if (!normalized || !allowed.has(normalized)) {
      res.status(403).json({
        ok: false,
        error: 'النطاق (Origin) غير مصرح له بالاتصال بهذا السيرفر. أضفه في ALLOWED_ORIGINS.',
      });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', normalized);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// Lightweight health endpoints for hosting providers & frontend checks
app.get('/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: 'nero-tv-camanime-proxy',
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
  });
});

app.get('/api/camanime/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: 'nero-tv-camanime-proxy',
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
  });
});

// 1. Proxy status (never exposes API key)
app.get('/api/camanime/status', (_req: Request, res: Response) => {
  resetQuotaIfNewUtcDay();
  pruneExpiredCache();
  const limit = getDailyLimit();
  res.json({
    service: 'nero-tv-camanime-proxy',
    configured: Boolean(getApiKey()),
    baseUrl: getCamAnimeBaseUrl(),
    provider: 'animeheaven',
    dailyUsed,
    dailyLimit: limit,
    remainingToday: Math.max(0, limit - dailyUsed),
    resetDateUtc: quotaDateUtc,
    cacheEntries: apiCache.size,
    commercialApproved: isCommercialApproved(),
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
  });
});

// 2. Documented CamAnime endpoint ONLY: GET /api/v1/stream/:animeId/:ep
app.get('/api/camanime/stream/:animeId/:ep', async (req: Request, res: Response) => {
  const animeId = sanitizePositiveIdParam(req.params.animeId, 999999999);
  const ep = sanitizePositiveIdParam(req.params.ep, 5000);
  if (!animeId || !ep) {
    res.status(400).json({
      ok: false,
      error: 'المعاملان animeId و ep يجب أن يكونا أرقاماً صحيحة موجبة.',
    });
    return;
  }

  const result = await callCamAnimeStreamUpstream(animeId, ep);
  resetQuotaIfNewUtcDay();
  const limit = getDailyLimit();

  if (!result.ok) {
    if (result.retryAfter) res.setHeader('Retry-After', result.retryAfter);
    res.status(result.status).json({
      ok: false,
      error: result.error,
      quota: { dailyUsed, dailyLimit: limit, remainingToday: Math.max(0, limit - dailyUsed) },
    });
    return;
  }

  res.json({
    ok: true,
    cached: result.cached,
    commercialApproved: isCommercialApproved(),
    quota: { dailyUsed, dailyLimit: limit, remainingToday: Math.max(0, limit - dailyUsed) },
    data: result.data,
  });
});

// Reject unknown routes cleanly with JSON 404
app.all('*', (_req: Request, res: Response) => {
  res.status(404).json({ ok: false, error: 'مسار غير موجود.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`NERO TV CamAnime proxy listening on http://0.0.0.0:${PORT}`);
});

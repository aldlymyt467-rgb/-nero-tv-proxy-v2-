# NERO TV — CamAnime Developer API Backend Proxy

خادم Node.js + Express مستقل لتشغيل تكامل **CamAnime Developer API** على استضافة خارجية (مثل **Render**)، مع إبقاء اسم المجلد `animedoc-proxy/` كما هو لتجنّب كسر إعداد `rootDir` على Render، وبدون وضع `CAMANIME_API_KEY` في الواجهة الأمامية أبداً.

## المسارات المتوفرة (وفق التوثيق الرسمي فقط)
- `GET /health` — فحص جاهزية الخدمة للاستضافة.
- `GET /api/camanime/status` — فحص حالة المفتاح والحصة اليومية وعدد عناصر الكاش وحالة الموافقة التجارية (لا يُرجِع المفتاح أبداً).
- `GET /api/camanime/stream/:animeId/:ep` ← يتصل بـ `GET https://camanjme.camanime.workers.dev/api/v1/stream/:animeId/:ep` بترويسة `x-api-key` (كاش ساعتين).

> لا يوفّر توثيق CamAnime الرسمي مسارات بحث أو تفاصيل أو قائمة حلقات أو ترجمات عربية منفصلة؛ لذلك لا يعرّف هذا السيرفر أي مسارات غير موثّقة.

## متغيرات البيئة المطلوبة في Render
| المتغير | القيمة | ملاحظات |
| --- | --- | --- |
| `CAMANIME_API_KEY` | مفتاحك السري من CamAnime | **سري على السيرفر فقط** — لا تضعه في الكود أو في `VITE_` |
| `CAMANIME_BASE_URL` | `https://camanjme.camanime.workers.dev` | الرابط الأساسي الرسمي (HTTPS) |
| `CAMANIME_DAILY_LIMIT` | `1000` | الحد اليومي للباقة المجانية بتوقيت UTC |
| `CAMANIME_COMMERCIAL_APPROVED` | `false` | أبقِهِ `false` حتى الحصول على موافقة تجارية مكتوبة من CamAnime |
| `ALLOWED_ORIGINS` | نطاقات واجهة NERO TV مفصولة بفاصلة | بدون `*` |
| `PORT` | تضبطه الاستضافة تلقائياً | الافتراضي `3000` |

## اختبار الحالة بعد النشر
```bash
BACKEND="https://nero-tv-animedoc-proxy.onrender.com"

# 1. فحص حالة المفتاح (يجب أن ترى "configured": true)
curl -sS "$BACKEND/api/camanime/status"

# 2. اختبار حلقة واحدة (مثال Black Clover الحلقة 1)
curl -sS "$BACKEND/api/camanime/stream/97940/1"
```

## ربط السيرفر بتطبيق NERO TV
أضف متغير البيئة التالي على سيرفر التطبيق الرئيسي إن أردت التمرير عبر Render بدلاً من مفتاح محلي:
```env
CAMANIME_PROXY_URL=https://nero-tv-animedoc-proxy.onrender.com
```
أو اترك `VITE_CAMANIME_API_BASE` فارغاً عند التشغيل عبر `server.ts` لتفادي مشاكل CORS.

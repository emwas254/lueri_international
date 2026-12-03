/**
 * Lueri International - Lucy proxy (Cloudflare Worker)
 *
 * Browser -> /api/lucy (this Worker) -> n8n webhook (secret header) -> OpenAI
 *
 * Secrets (never commit; set with `wrangler secret put`):
 *   N8N_WEBHOOK_URL     production n8n webhook URL
 *   LUCY_SHARED_SECRET  value n8n checks in the X-Lucy-Secret header
 *
 * Any non-200 response makes the front end fall back to the Supabase Lucy.
 */
const ALLOWED_ORIGINS = new Set([
  'https://lueriinternational.com',
  'https://www.lueriinternational.com',
]);
const LOCALES = new Set(['en', 'sw', 'fr', 'es', 'ar', 'pt', 'zh']);
const MAX_BODY_BYTES = 8192;
const MAX_MESSAGE_CHARS = 500;
const MAX_HISTORY_ITEMS = 8;
const MAX_REPLY_CHARS = 900;
const UPSTREAM_TIMEOUT_MS = 12000;

const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, {      status,
    headers: { ...BASE_HEADERS, ...extra },
  });
}

function clean(value, max) {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function sanitizeBody(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const message = clean(input.message, MAX_MESSAGE_CHARS);
  if (!message) return null;
  const locale = LOCALES.has(input.locale) ? input.locale : 'en';
  const history = (Array.isArray(input.history) ? input.history : [])
    .slice(-MAX_HISTORY_ITEMS)
    .filter((h) => h && (h.role === 'user' || h.role === 'assistant'))
    .map((h) => ({ role: h.role, content: clean(h.content, MAX_MESSAGE_CHARS) }));
  return { message, locale, history };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/lucy') return json({ error: 'Not found' }, 404);
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });

    // Defense in depth only: Origin can be forged by scripts. Real protection is the limits below.
    if (!ALLOWED_ORIGINS.has(request.headers.get('Origin') || '')) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) {
      return json({ error: 'Unsupported media type' }, 415);
    }
    if (!env.N8N_WEBHOOK_URL || !env.LUCY_SHARED_SECRET) {
      return json({ error: 'Unavailable' }, 503);
    }

    // Rate limits (approximate, applied per Cloudflare location).
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const [perIp, global] = await Promise.all([
      env.LUCY_IP_LIMITER.limit({ key: ip }),
      env.LUCY_GLOBAL_LIMITER.limit({ key: 'global' }),
    ]);
    if (!perIp.success || !global.success) {
      return json({ error: 'Too many requests' }, 429, { 'Retry-After': '30' });
    }

    const declared = Number(request.headers.get('Content-Length') || 0);
    if (declared > MAX_BODY_BYTES) return json({ error: 'Payload too large' }, 413);
    let raw;
    try {
      raw = await request.text();
    } catch {
      return json({ error: 'Bad request' }, 400);
    }
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
      return json({ error: 'Payload too large' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return json({ error: 'Bad request' }, 400);
    }
    const body = sanitizeBody(parsed);
    if (!body) return json({ error: 'Bad request' }, 400);

    let upstream;
    try {
      upstream = await fetch(env.N8N_WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Lucy-Secret': env.LUCY_SHARED_SECRET,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return json({ error: 'Upstream unavailable' }, 502);
    }
    if (upstream.status !== 200) return json({ error: 'Upstream error' }, 502);

    let data;
    try {
      data = await upstream.json();
    } catch {
      return json({ error: 'Upstream error' }, 502);
    }
    const reply = typeof data?.reply === 'string' ? data.reply.trim().slice(0, MAX_REPLY_CHARS) : '';
    if (!reply) return json({ error: 'Upstream error' }, 502);

    // Pass through only the fields the front end uses.
    return json({
      reply,
      escalate: data.escalate === true,
      intent: clean(data.intent || 'other', 30),
    });
  },
};

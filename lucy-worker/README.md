# Lucy proxy (Cloudflare Worker)

Browser -> `https://lueriinternational.com/api/lucy` (this Worker) -> n8n webhook -> OpenAI.

The browser never sees the n8n URL or the shared secret. Any non-200 from this Worker makes
`lucy-ui-v3.js` fall back to the Supabase Lucy silently.

## What it enforces
- POST only, JSON only, allowed Origins only (defence in depth; Origin can be forged by scripts).
- Max body 8 KB, message max 500 chars, history max 8 items, 7 locales; unknown fields dropped.
- Rate limits via the Workers Rate Limiting binding: 12 requests/min per IP and 200/min global
  (limits are approximate and counted per Cloudflare location, so treat them as abuse protection,
  not billing control).
- 12 s upstream timeout; upstream must return HTTP 200 with a non-empty `reply`.
- Message content is never logged.

## Deploy (done by the owner, not by CI)
1. DNS for lueriinternational.com and www must be proxied (orange cloud) so the route can run.
2. `cd lucy-worker && npx wrangler deploy`
3. Generate a long random secret (e.g. `openssl rand -base64 32`) and store it twice:
   - `npx wrangler secret put LUCY_SHARED_SECRET`
   - n8n: Credentials > Header Auth, name `X-Lucy-Secret`, value = the same secret
4. `npx wrangler secret put N8N_WEBHOOK_URL` (the production webhook URL from n8n)
5. Test: `curl -i -X POST https://lueriinternational.com/api/lucy -H 'Origin: https://lueriinternational.com' -H 'Content-Type: application/json' -d '{"message":"hello","locale":"en"}'`

Never commit the secret or the webhook URL. Rotate the secret in both places if it ever leaks.

## Cost control (separate from this Worker)
Use a dedicated OpenAI project for the n8n workflow and enable a hard monthly spend limit on that
project (alerts alone do not stop traffic). Enforcement can lag slightly, so set the limit below
what you can afford to lose.

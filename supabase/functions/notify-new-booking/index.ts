// Telegram alert for new bookings. Called by a Supabase Database Webhook (INSERT on public.bookings).
// Secrets (set in the Supabase dashboard, never in git): TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, NOTIFY_WEBHOOK_SECRET.
const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const CHAT = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";
const SECRET = Deno.env.get("NOTIFY_WEBHOOK_SECRET") ?? "";

const esc = (v: unknown) => String(v ?? "").replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
const waPhone = (p: unknown) => {
  const d = String(p ?? "").replace(/\D/g, "");
  if (d.startsWith("254")) return d;
  if (d.startsWith("0")) return "254" + d.slice(1);
  return d.length === 9 ? "254" + d : d;
};
const same = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!SECRET || !same(req.headers.get("x-webhook-secret") ?? "", SECRET)) return new Response("Forbidden", { status: 403 });
  if (!TOKEN || !CHAT) return new Response("Not configured", { status: 500 });

  const body = await req.json().catch(() => null) as { type?: string; record?: Record<string, unknown> } | null;
  const r = body?.record;
  if (body?.type !== "INSERT" || !r) return new Response("ignored", { status: 200 });

  const priced = r.quoted_amount_kes != null;
  const phone = String(r.phone ?? r.contact_phone ?? "");
  const wa = waPhone(phone);
  const hello = `Hi ${r.customer_name ?? ""}, this is Lueri about your delivery ${r.reference ?? ""} from ${r.pickup ?? ""} to ${r.dropoff ?? ""}.`;
  const lines = [
    priced ? "🟢 <b>New booking (priced)</b>" : "🔴 <b>New request: NEEDS A QUOTE</b>",
    `Ref: <code>${esc(r.reference)}</code>`,
    `${esc(r.pickup)} → ${esc(r.dropoff)}`,
    `Item: ${esc(r.details)}`,
    `When: ${esc(r.preferred_time)}`,
    priced ? `Quoted: KES ${esc(r.quoted_amount_kes)}` : "Quoted: none yet",
    `Customer: ${esc(r.customer_name)} · ${esc(phone)}`,
    wa ? `<a href="https://wa.me/${wa}?text=${encodeURIComponent(hello)}">Reply on WhatsApp</a>` : "",
  ].filter(Boolean);

  try {
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: CHAT, text: lines.join("\n"), parse_mode: "HTML", disable_web_page_preview: true }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) { console.error("telegram send failed", res.status); return new Response("telegram error", { status: 502 }); }
  } catch (e) {
    console.error("telegram send error", (e as Error).name);
    return new Response("telegram error", { status: 502 });
  }
  return new Response("ok", { status: 200 });
});
// Public: price a delivery from two coordinates. Returns ONLY the price and a quote id, never the cost breakdown.
// The authoritative price is stored in distance_quotes; payment must charge that row (server-side), never a client number.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, clientIp, inBbox, rateLimited } from "../_shared/delivery-link.ts";
import { DEFAULT_BASES, DEFAULT_CONFIG, estimateLegs, pickBases, quoteOptions, type Base, type PricingConfig, type Quote, type RouteLegs } from "../_shared/pricing-engine.ts";

const URL_ = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE = Deno.env.get("SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const LOCATIONIQ_API_KEY = Deno.env.get("LOCATIONIQ_API_KEY") ?? "";
// Start points: CBD and Kariobangi South. The Kariobangi coordinates in DEFAULT_BASES are APPROXIMATE:
// set LUERI_BASES to a JSON array like [{"name":"CBD","lat":-1.2864,"lng":36.8172},{"name":"Kariobangi South","lat":..,"lng":..}].
function loadBases(): Base[] {
  try {
    const raw = Deno.env.get("LUERI_BASES");
    if (!raw) return DEFAULT_BASES;
    const a = JSON.parse(raw);
    const ok = Array.isArray(a) && a.length > 0 && a.every((b) => typeof b?.name === "string" && Number.isFinite(b.lat) && Number.isFinite(b.lng));
    return ok ? a as Base[] : DEFAULT_BASES;
  } catch { return DEFAULT_BASES; }
}
const BASES = loadBases();
const SERVICE_BBOX = Deno.env.get("SERVICE_BBOX") ?? undefined;
const QUOTE_TTL_MIN = 15;
const admin = createClient(URL_, SERVICE);

let cfgCache: { at: number; cfg: PricingConfig } | null = null;
async function getConfig(): Promise<PricingConfig> {
  if (cfgCache && Date.now() - cfgCache.at < 600_000) return cfgCache.cfg;
  try {
    const { data, error } = await admin.from("pricing_config").select("config").eq("id", 1).maybeSingle();
    if (error) throw error;
    const o = (data?.config ?? {}) as Partial<PricingConfig>;
    const clean: Partial<PricingConfig> = {};
    for (const k of Object.keys(DEFAULT_CONFIG) as (keyof PricingConfig)[]) {
      const v = Number((o as Record<string, unknown>)[k]);
      if (Number.isFinite(v) && (o as Record<string, unknown>)[k] != null) (clean as Record<string, number>)[k] = v;
    }
    const cfg = { ...DEFAULT_CONFIG, ...clean };
    cfgCache = { at: Date.now(), cfg };
    return cfg;
  } catch (e) {
    console.error("pricing_config read failed, using cache/defaults", e);
    return cfgCache?.cfg ?? DEFAULT_CONFIG;
  }
}

// One OSRM-style directions call: start base -> pickup -> drop-off -> end base gives three legs.
// Start is the base nearest the pickup, end is the base nearest the drop-off.
async function routeLegs(pickup: [number, number], drop: [number, number]): Promise<{ legs: RouteLegs; start: Base; end: Base }> {
  const { start, end } = pickBases(BASES, pickup, drop);
  const S: [number, number] = [start.lat, start.lng], E: [number, number] = [end.lat, end.lng];
  const fallback = () => ({ legs: estimateLegs(S, pickup, drop, 1.4, 22, E), start, end });
  if (!LOCATIONIQ_API_KEY || await rateLimited(admin, "locationiq-day", "all", 400, 86400)) return fallback();
  const pts = [S, pickup, drop, E].map(([la, ln]) => `${ln},${la}`).join(";");
  const url = `https://us1.locationiq.com/v1/directions/driving/${pts}?key=${LOCATIONIQ_API_KEY}&overview=false&steps=false`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return fallback();
    const j = await r.json();
    const legs = j?.routes?.[0]?.legs;
    if (!Array.isArray(legs) || legs.length !== 3) return fallback();
    const km = (i: number) => Number(legs[i].distance) / 1000, min = (i: number) => Number(legs[i].duration) / 60;
    const out: RouteLegs = { deadKm: km(0), deadMin: min(0), loadKm: km(1), loadMin: min(1), retKm: km(2), retMin: min(2) };
    if (Object.values(out).some((v) => typeof v === "number" && !Number.isFinite(v))) return fallback();
    return { legs: out, start, end };
  } catch {
    return fallback();
  }
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);

Deno.serve(async (req) => {
  const cors = corsHeaders(req);
  const json = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  if (await rateLimited(admin, "delivery-quote", clientIp(req), 20, 60)) return json({ error: "Too many requests" }, 429);

  const b = await req.json().catch(() => null) as Record<string, unknown> | null;
  const p = (b?.pickup ?? {}) as Record<string, unknown>, d = (b?.dropoff ?? {}) as Record<string, unknown>;
  const pickup: [number, number] = [num(p.lat), num(p.lng)], drop: [number, number] = [num(d.lat), num(d.lng)];
  if (pickup.some(Number.isNaN) || drop.some(Number.isNaN)) return json({ error: "pickup and dropoff need numeric lat and lng" }, 400);
  if (!inBbox(pickup[0], pickup[1], SERVICE_BBOX) || !inBbox(drop[0], drop[1], SERVICE_BBOX)) {
    return json({ ok: true, decision: "decline", price_kes: null, message: "Sorry, that location is outside our current delivery area." });
  }
  const service = b?.service === "express" ? "express" : "standard";
  const weight = Math.min(Math.max(num(b?.weight_kg) || 0, 0), 500);
  const wait = Math.min(Math.max(num(b?.wait_min) || 0, 0), 60);

  const cfg = await getConfig();
  const { legs, start, end } = await routeLegs(pickup, drop);
  const now = new Date();
  const opts = quoteOptions(legs, { service, weightKg: weight, waitMin: wait, when: now }, cfg, now);

  // Estimated distance (routing down or daily cap hit) is never a firm price: send it to manual review.
  if (legs.estimated && opts.now.decision === "auto") {
    opts.now = { ...opts.now, decision: "review", priceKes: null, reasons: [...opts.now.reasons, "Routing unavailable: manual price required."] };
    opts.scheduled = null;
  }
  const expiresAt = new Date(now.getTime() + QUOTE_TTL_MIN * 60_000).toISOString();
  const save = async (label: "standard" | "express" | "scheduled", q: Quote) => {
    const { data: row, error } = await admin.from("distance_quotes").insert({
      expires_at: expiresAt, pickup_lat: pickup[0], pickup_lng: pickup[1], drop_lat: drop[0], drop_lng: drop[1],
      service: label, inputs: { weight_kg: weight, wait_min: wait, start: start.name, end: end.name }, legs, quote: q,
      price_kes: q.priceKes, decision: q.decision, estimated: q.estimated,
    }).select("id").single();
    if (error) { console.error("distance_quotes insert failed", error); return null; }
    return row.id as string;
  };

  const nowId = await save(service, opts.now);
  if (!nowId) return json({ error: "Could not create quote" }, 500);
  const out: Record<string, unknown> = { ok: true, expires_at: expiresAt, decision: opts.now.decision };
  if (opts.now.decision === "auto") Object.assign(out, { quote_id: nowId, price_kes: opts.now.priceKes });
  else if (opts.now.decision === "review") Object.assign(out, { quote_id: nowId, price_kes: null, message: "This route needs a manual price for immediate dispatch. A Lueri team member will confirm it shortly." });
  else return json({ ok: true, quote_id: nowId, decision: "decline", price_kes: null, message: "Sorry, that distance is outside our automatic delivery range. Please WhatsApp us." });

  if (opts.scheduled && opts.scheduled.decision === "auto") {
    const sid = await save("scheduled", opts.scheduled);
    if (sid) out.scheduled = { quote_id: sid, price_kes: opts.scheduled.priceKes, window: opts.scheduledWindow, saving_kes: opts.scheduledSavingKes };
  }
  return json(out);
});

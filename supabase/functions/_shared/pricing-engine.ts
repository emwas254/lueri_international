// Lueri distance-based pricing engine. Pure and dependency-free (runs in Deno edge functions and Node tests).
//
// Why this exists: a Lueri rider is usually based in the CBD. A Karen -> Westlands job is not one trip,
// it is three: rider -> pickup (empty), pickup -> drop-off (loaded), drop-off -> back toward town (empty).
// Competitors (Bolt, Uber, Little) dispatch the NEAREST driver, so their empty leg is short. Ours is not.
// This engine prices what the job really costs us, then compares it with what the market charges.
//
// Every default below is an ASSUMPTION unless marked VERIFIED. Recalibrate from real jobs (cost_actuals).

export interface PricingConfig {
  fuelPerLitre: number;        // VERIFIED 226.96 = EPRA Nairobi Super Petrol, 15 Nov-14 Dec 2026. Update monthly (EPRA review ~14th).
  kmPerLitre: number;          // bike in city traffic, ASSUMPTION
  wearPerKm: number;           // tyres, chain, oil, servicing, ASSUMPTION
  riderRatePerHr: number;      // value of rider/owner time. 250 is the figure already used in price-floor.ts
  overheadPerJob: number;      // phone, app, admin. Same default as price-floor.ts
  stopMinutes: number;         // total handling/waiting at pickup + drop-off (both stops)
  payFeePct: number;           // payment processing, same as price-floor.ts
  riskPct: number;             // loss/damage/failed-delivery allowance, same as price-floor.ts
  targetMargin: number;        // minimum margin on price
  returnShare: number;         // share of the empty return leg charged to the job (0 = rider finds backhaul, 1 = none)
  bikeTimeFactor: number;      // bike vs car routing time (bikes filter through traffic)
  maxServiceKm: number;        // hard cap on loaded distance for automatic quotes
  expressUplift: number;       // extra on top of standard price for "now" dispatch
  reviewAboveMarket: number;   // if cost floor > market high * this, do not auto-quote
  minPriceKes: number;
  roundTo: number;
  conditionsMultiplier: number; // road conditions you set by hand in pricing_config: 1 = normal, 1.3 = protests/closures/flooding
  nightStartHour: number;       // pickups from this hour (EAT) until 06:00 carry a safety surcharge
  nightSurchargePct: number;
  scheduledReturnShare: number; // return-leg share when the job is batched into a scheduled midday window
  farKm: number;                // loaded km above which a scheduled option is offered next to "now"
}

export const DEFAULT_CONFIG: PricingConfig = {
  fuelPerLitre: 226.96,
  kmPerLitre: 38,
  wearPerKm: 4,
  riderRatePerHr: 250,
  overheadPerJob: 25,
  stopMinutes: 16,
  payFeePct: 0.025,
  riskPct: 0.05,
  targetMargin: 0.25,
  returnShare: 0.5,
  bikeTimeFactor: 0.85,
  maxServiceKm: 35,
  expressUplift: 0.15,
  reviewAboveMarket: 1.35,
  minPriceKes: 100,
  roundTo: 10,
  conditionsMultiplier: 1,
  nightStartHour: 20,
  nightSurchargePct: 0.15,
  scheduledReturnShare: 0.25,
  farKm: 12,
};

export interface RouteLegs {
  deadKm: number; deadMin: number;   // rider start -> pickup (empty)
  loadKm: number; loadMin: number;   // pickup -> drop-off (loaded)
  retKm: number;  retMin: number;    // drop-off -> back toward base (empty)
  estimated?: boolean;               // true when routing API failed and we used straight-line x circuity
  onFoot?: boolean;                  // short CBD hops done on foot: no fuel or wear
}

export interface JobOptions {
  service?: "standard" | "express";
  when?: Date;                       // pickup time; drives the traffic multiplier
  rain?: boolean;
  weightKg?: number;
  waitMin?: number;                  // expected extra waiting (e.g. building access, cash collection)
  extrasKes?: number;                // trolley hire, parking, etc.
}

export interface Quote {
  decision: "auto" | "review" | "decline";
  priceKes: number | null;
  floorKes: number;
  marketLowKes: number;
  marketHighKes: number;
  marginKes: number;
  marginPct: number;
  billableKm: number;
  billableMin: number;
  trafficMultiplier: number;
  deadheadSharePct: number;          // how much of the cost is the empty legs
  breakdown: Record<string, number>;
  reasons: string[];
  estimated: boolean;
}

// Nairobi traffic multiplier on routing time (OSRM-style routes are free-flow). ASSUMPTION: calibrate from logged jobs.
export function trafficMultiplier(when: Date | undefined, rain = false): number {
  let m = 1;
  if (when) {
    // Africa/Nairobi is UTC+3 with no DST.
    const t = new Date(when.getTime() + 3 * 3600_000);
    const dow = t.getUTCDay(), h = t.getUTCHours() + t.getUTCMinutes() / 60;
    if (dow === 0) m = 0.9;
    else if (h >= 6.5 && h < 9.5) m = 1.6;
    else if (h >= 16.5 && h < 20) m = dow === 5 ? 2.0 : 1.8;
    else if (h >= 9.5 && h < 16.5) m = 1.2;
  }
  return +(m * (rain ? 1.3 : 1)).toFixed(2);
}

// What competitors charge, fitted to published Nairobi ranges (loaded km only, because they dispatch the nearest rider):
// ~KES 150-250 short intra-zone, 250-350 for ~5 km, 500-800 express for far zones. ASSUMPTION: re-fit monthly by getting
// real quotes from Bolt, Uber and Little for 5 sample routes.
export function marketRange(loadKm: number): { low: number; high: number } {
  return { low: Math.round(120 + 28 * loadKm), high: Math.round(150 + 45 * loadKm) };
}

const roundUp = (n: number, to: number) => Math.ceil(n / to) * to;

export function quoteDelivery(legs: RouteLegs, opts: JobOptions = {}, cfg: PricingConfig = DEFAULT_CONFIG): Quote {
  const reasons: string[] = [];
  const tm = trafficMultiplier(opts.when, opts.rain);
  const timeFactor = (legs.onFoot ? 1 : cfg.bikeTimeFactor) * tm * cfg.conditionsMultiplier;
  const rs = cfg.returnShare;

  const billableKm = legs.deadKm + legs.loadKm + legs.retKm * rs;
  const driveMin = (legs.deadMin + legs.loadMin + legs.retMin * rs) * timeFactor;
  const billableMin = driveMin + cfg.stopMinutes + (opts.waitMin ?? 0);

  const fuel = legs.onFoot ? 0 : (billableKm / cfg.kmPerLitre) * cfg.fuelPerLitre;
  const wear = legs.onFoot ? 0 : billableKm * cfg.wearPerKm;
  const time = (billableMin / 60) * cfg.riderRatePerHr;
  const extras = opts.extrasKes ?? 0;
  const fixed = fuel + wear + time + extras + cfg.overheadPerJob;

  // fee and risk scale with price, so solve price = fixed / (1 - margin - fee - risk)
  const denom = 1 - cfg.targetMargin - cfg.payFeePct - cfg.riskPct;
  const floor = Math.ceil(fixed / denom);
  const { low, high } = marketRange(legs.loadKm);

  let decision: Quote["decision"] = "auto";
  if (legs.loadKm > cfg.maxServiceKm) {
    decision = "decline"; reasons.push("Beyond automatic service distance.");
  }
  if ((opts.weightKg ?? 0) > 30) {
    decision = decision === "decline" ? decision : "review"; reasons.push("Heavy load: needs vehicle or trolley decision.");
  }
  if (floor > high * cfg.reviewAboveMarket) {
    if (decision === "auto") decision = "review";
    reasons.push("Cost floor is well above market. Quote by hand, batch the job, or use a nearer rider.");
  } else if (floor > high) {
    reasons.push("Priced above market because of empty-leg cost. Expect lower conversion.");
  }

  // Position inside the market band, then never below the cost floor.
  const positioned = low + 0.15 * (high - low);
  let price = Math.max(floor, positioned, cfg.minPriceKes);
  if (opts.service === "express") price *= 1 + cfg.expressUplift;
  if (isNight(opts.when, cfg.nightStartHour)) { price *= 1 + cfg.nightSurchargePct; reasons.push("Night safety surcharge applied."); }
  if (cfg.conditionsMultiplier > 1) reasons.push("Road conditions multiplier active.");
  price = roundUp(price, cfg.roundTo);

  const fee = price * cfg.payFeePct, risk = price * cfg.riskPct;
  const margin = price - fixed - fee - risk;
  const deadCost = legs.deadKm * ((cfg.fuelPerLitre / cfg.kmPerLitre) + cfg.wearPerKm) + (legs.deadMin * timeFactor / 60) * cfg.riderRatePerHr;
  const retCost = legs.retKm * rs * ((cfg.fuelPerLitre / cfg.kmPerLitre) + cfg.wearPerKm) + (legs.retMin * rs * timeFactor / 60) * cfg.riderRatePerHr;

  if (legs.estimated) reasons.push("Distance estimated (routing unavailable); verify before confirming.");

  return {
    decision: decision === "decline" ? "decline" : decision,
    priceKes: decision === "auto" ? price : null,
    floorKes: floor, marketLowKes: low, marketHighKes: high,
    marginKes: Math.round(margin), marginPct: +(margin / price * 100).toFixed(1),
    billableKm: +billableKm.toFixed(1), billableMin: Math.round(billableMin), trafficMultiplier: tm,
    deadheadSharePct: Math.round(((deadCost + retCost) / fixed) * 100),
    breakdown: { fuel: Math.round(fuel), wear: Math.round(wear), time: Math.round(time), extras: Math.round(extras), overhead: cfg.overheadPerJob, payFee: Math.round(fee), risk: Math.round(risk) },
    reasons, estimated: !!legs.estimated,
  };
}

// Fallback when the routing API is down: straight-line x circuity. Slightly pessimistic on time so we do not underprice.
export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371, rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
export function estimateLegs(base: [number, number], pickup: [number, number], drop: [number, number], circuity = 1.4, kmh = 22, endBase: [number, number] = base): RouteLegs {
  const d = (a: [number, number], b: [number, number]) => haversineKm(a[0], a[1], b[0], b[1]) * circuity;
  const dead = d(base, pickup), load = d(pickup, drop), ret = d(drop, endBase);
  const mins = (km: number) => (km / kmh) * 60;
  return { deadKm: dead, deadMin: mins(dead), loadKm: load, loadMin: mins(load), retKm: ret, retMin: mins(ret), estimated: true };
}

function isNight(when: Date | undefined, startHour: number): boolean {
  if (!when) return false;
  const h = new Date(when.getTime() + 3 * 3600_000).getUTCHours();
  return h >= startHour || h < 6;
}

// ---- Two start points: CBD and Kariobangi South (home). Coordinates are APPROXIMATE: set the real ones in env. ----
export interface Base { name: string; lat: number; lng: number }
export const DEFAULT_BASES: Base[] = [
  { name: "CBD", lat: -1.2864, lng: 36.8172 },
  { name: "Kariobangi South", lat: -1.2655, lng: 36.8895 },
];
// Start from whichever base is nearest the pickup, finish at whichever is nearest the drop-off.
export function pickBases(bases: Base[], pickup: [number, number], drop: [number, number]): { start: Base; end: Base } {
  const nearest = (pt: [number, number]) =>
    bases.reduce((a, b) => (haversineKm(b.lat, b.lng, pt[0], pt[1]) < haversineKm(a.lat, a.lng, pt[0], pt[1]) ? b : a));
  return { start: nearest(pickup), end: nearest(drop) };
}

// Next weekday midday window (11:00 EAT) used for batched, scheduled jobs. Avoids both traffic peaks.
export function nextMidday(now: Date): Date {
  const eat = new Date(now.getTime() + 3 * 3600_000);
  let y = eat.getUTCFullYear(), m = eat.getUTCMonth(), d = eat.getUTCDate();
  let target = Date.UTC(y, m, d, 11, 0) - 3 * 3600_000;
  if (now.getTime() > target - 3600_000) target += 24 * 3600_000;
  while (new Date(target + 3 * 3600_000).getUTCDay() === 0) target += 24 * 3600_000; // skip Sunday
  return new Date(target);
}

export interface QuoteOptions { now: Quote; scheduled: Quote | null; scheduledWindow: string | null; scheduledSavingKes: number | null }

// "Be wise" rule: always compute the true cost for dispatching now. For far jobs, or whenever "now" would need a manual
// review, also offer a scheduled midday window, where the rider can combine jobs (less empty return) and avoids peak traffic.
export function quoteOptions(legs: RouteLegs, opts: JobOptions = {}, cfg: PricingConfig = DEFAULT_CONFIG, nowDate: Date = new Date()): QuoteOptions {
  const now = quoteDelivery(legs, { ...opts, when: opts.when ?? nowDate }, cfg);
  const far = legs.loadKm > cfg.farKm || now.decision === "review";
  if (!far || now.decision === "decline") return { now, scheduled: null, scheduledWindow: null, scheduledSavingKes: null };
  const when = nextMidday(nowDate);
  const scheduled = quoteDelivery(legs, { ...opts, service: "standard", when }, { ...cfg, returnShare: cfg.scheduledReturnShare });
  const saving = now.priceKes != null && scheduled.priceKes != null ? now.priceKes - scheduled.priceKes : null;
  // A scheduled option that saves almost nothing is noise: only show it when it helps (or when "now" needs manual review).
  if (saving !== null && saving < 50) return { now, scheduled: null, scheduledWindow: null, scheduledSavingKes: null };
  return { now, scheduled, scheduledWindow: "11:00-15:00", scheduledSavingKes: saving };
}

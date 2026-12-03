import test from "node:test";
import assert from "node:assert/strict";
import { quoteDelivery, quoteOptions, pickBases, nextMidday, trafficMultiplier, marketRange, estimateLegs, DEFAULT_BASES, DEFAULT_CONFIG, type RouteLegs } from "../supabase/functions/_shared/pricing-engine.ts";

const mk = (deadKm: number, loadKm: number, retKm: number, kmh = 28): RouteLegs =>
  ({ deadKm, deadMin: deadKm / kmh * 60, loadKm, loadMin: loadKm / kmh * 60, retKm, retMin: retKm / kmh * 60 });
const offPeak = new Date("2026-12-08T11:00:00+03:00");
const peak = new Date("2026-12-08T17:30:00+03:00");

test("auto price is never below the cost floor and margin meets target (within rounding)", () => {
  for (const legs of [mk(0.5, 4, 3.5), mk(0.5, 6, 6), mk(2, 18, 6), mk(19, 18, 6)]) {
    const q = quoteDelivery(legs, { when: offPeak });
    if (q.priceKes != null) {
      assert.ok(q.priceKes >= q.floorKes);
      assert.ok(q.marginPct >= DEFAULT_CONFIG.targetMargin * 100 - 0.5, `margin ${q.marginPct}`);
    }
  }
});
test("empty-leg distance raises the price (deadhead matters)", () => {
  const near = quoteDelivery(mk(2, 18, 6), { when: offPeak });
  const far = quoteDelivery(mk(19, 18, 6), { when: offPeak });
  assert.ok(far.floorKes > near.floorKes * 1.3);
  assert.ok(far.deadheadSharePct > near.deadheadSharePct);
});
test("price rises with loaded distance", () => {
  const a = quoteDelivery(mk(0.5, 3, 3), { when: offPeak }).floorKes;
  const b = quoteDelivery(mk(0.5, 8, 8), { when: offPeak }).floorKes;
  assert.ok(b > a);
});
test("peak traffic costs more than off-peak; Sunday less; rain adds", () => {
  assert.equal(trafficMultiplier(peak), 1.8);
  assert.ok(trafficMultiplier(new Date("2026-12-04T18:00:00+03:00")) === 2.0); // Friday evening
  assert.equal(trafficMultiplier(new Date("2026-12-06T12:00:00+03:00")), 0.9); // Sunday
  assert.ok(trafficMultiplier(offPeak, true) > trafficMultiplier(offPeak));
  const p = quoteDelivery(mk(0.5, 6, 6), { when: peak }).floorKes;
  const o = quoteDelivery(mk(0.5, 6, 6), { when: offPeak }).floorKes;
  assert.ok(p > o);
});
test("decline beyond max service distance; review when far above market or heavy", () => {
  assert.equal(quoteDelivery(mk(5, 40, 5), { when: offPeak }).decision, "decline");
  assert.equal(quoteDelivery(mk(19, 18, 6), { when: peak }).decision, "review");
  assert.equal(quoteDelivery(mk(0.5, 4, 3), { weightKg: 45, when: offPeak }).decision, "review");
  assert.equal(quoteDelivery(mk(19, 18, 6), { when: peak }).priceKes, null);
});
test("fuel price change moves the price (EPRA review sensitivity)", () => {
  const base = quoteDelivery(mk(0.5, 6, 6), { when: offPeak }).floorKes;
  const hi = quoteDelivery(mk(0.5, 6, 6), { when: offPeak }, { ...DEFAULT_CONFIG, fuelPerLitre: 260 }).floorKes;
  assert.ok(hi > base);
});
test("express costs more than standard", () => {
  const s = quoteDelivery(mk(0.5, 6, 6), { when: offPeak, service: "standard" });
  const e = quoteDelivery(mk(0.5, 6, 6), { when: offPeak, service: "express" });
  assert.ok((e.priceKes as number) > (s.priceKes as number));
});
test("on-foot CBD hop has no fuel or wear", () => {
  const q = quoteDelivery({ deadKm: 0, deadMin: 0, loadKm: 1, loadMin: 12, retKm: 0, retMin: 0, onFoot: true }, { when: offPeak });
  assert.equal(q.breakdown.fuel, 0); assert.equal(q.breakdown.wear, 0);
});
test("market band is increasing and matches published ranges roughly", () => {
  const m5 = marketRange(5);
  assert.ok(m5.low >= 240 && m5.high <= 400);
  assert.ok(marketRange(10).high > m5.high);
});
test("fallback estimate flags itself and is pessimistic", () => {
  const legs = estimateLegs([-1.2864, 36.8172], [-1.3190, 36.7090], [-1.2670, 36.8110]);
  assert.equal(legs.estimated, true);
  const q = quoteDelivery(legs, { when: offPeak });
  assert.equal(q.estimated, true);
  assert.ok(q.reasons.some((r) => /estimated/i.test(r)));
});

test("pickBases: east-side pickup starts at Kariobangi, town drop ends at CBD", () => {
  const { start, end } = pickBases(DEFAULT_BASES, [-1.2185, 36.8860] /* Roysambu */, [-1.2864, 36.8172] /* CBD */);
  assert.equal(start.name, "Kariobangi South"); assert.equal(end.name, "CBD");
  const w = pickBases(DEFAULT_BASES, [-1.2670, 36.8110], [-1.3190, 36.7090]);
  assert.equal(w.start.name, "CBD");
});
test("night pickups carry a safety surcharge", () => {
  const day = quoteDelivery(mk(0.5, 6, 6), { when: offPeak }).priceKes as number;
  const night = quoteDelivery(mk(0.5, 6, 6), { when: new Date("2026-12-08T21:00:00+03:00") }).priceKes as number;
  assert.ok(night > day);
});
test("conditionsMultiplier (rain/protests/closures) raises the price", () => {
  const a = quoteDelivery(mk(0.5, 6, 6), { when: offPeak }).floorKes;
  const b = quoteDelivery(mk(0.5, 6, 6), { when: offPeak }, { ...DEFAULT_CONFIG, conditionsMultiplier: 1.3 }).floorKes;
  assert.ok(b > a);
});
test("far peak job: now = review, scheduled midday option is auto and cheaper than the true now cost", () => {
  const legs = mk(19, 18, 6);
  const o = quoteOptions(legs, { when: peak }, DEFAULT_CONFIG, peak);
  assert.equal(o.now.decision, "review");
  assert.ok(o.scheduled && o.scheduled.decision === "auto");
  assert.ok((o.scheduled!.priceKes as number) < o.now.floorKes);
  assert.equal(o.scheduledWindow, "11:00-15:00");
});
test("short job offers no scheduled option", () => {
  assert.equal(quoteOptions(mk(0.5, 4, 3.5), { when: offPeak }, DEFAULT_CONFIG, offPeak).scheduled, null);
});
test("nextMidday is a weekday 11:00 EAT in the future", () => {
  const n = new Date("2026-12-05T15:00:00+03:00"); // Saturday afternoon
  const m = nextMidday(n);
  const eat = new Date(m.getTime() + 3 * 3600_000);
  assert.equal(eat.getUTCDay(), 1); assert.equal(eat.getUTCHours(), 11); assert.ok(m > n);
});

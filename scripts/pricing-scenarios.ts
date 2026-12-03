import { quoteOptions, pickBases, estimateLegs, DEFAULT_BASES, DEFAULT_CONFIG } from "../supabase/functions/_shared/pricing-engine.ts";
// Distances are STRAIGHT-LINE x 1.4 estimates from approximate coordinates. Real routing will differ: use for direction, not precision.
const P: Record<string, [number, number]> = {
  CBD: [-1.2864, 36.8172], Westlands: [-1.2670, 36.8110], Karen: [-1.3190, 36.7090], Eastleigh: [-1.2745, 36.8480],
  Roysambu: [-1.2185, 36.8860], UpperHill: [-1.2990, 36.8160], Pipeline: [-1.3100, 36.9000],
};
const tue = (h: string) => new Date(`2026-12-08T${h}:00+03:00`);
const jobs: [string, string, string, Date][] = [
  ["Westlands", "Karen", "now 11:00", tue("11:00")], ["Karen", "Westlands", "now 11:00", tue("11:00")],
  ["Karen", "Westlands", "now 17:30", tue("17:30")], ["Karen", "Westlands", "now 21:00", tue("21:00")],
  ["Eastleigh", "Roysambu", "now 11:00", tue("11:00")], ["Pipeline", "CBD", "now 11:00", tue("11:00")],
  ["CBD", "UpperHill", "now 11:00", tue("11:00")], ["CBD", "Westlands", "now 11:00", tue("11:00")],
];
for (const [a, b, label, when] of jobs) {
  const { start, end } = pickBases(DEFAULT_BASES, P[a], P[b]);
  const legs = estimateLegs([start.lat, start.lng], P[a], P[b], 1.4, 24, [end.lat, end.lng]);
  const o = quoteOptions(legs, { when }, DEFAULT_CONFIG, when);
  const n = o.now, s = o.scheduled;
  console.log(`${(a + " -> " + b).padEnd(24)} ${label.padEnd(10)} start ${start.name.padEnd(16)} load ${legs.loadKm.toFixed(0).padStart(2)}km dead ${legs.deadKm.toFixed(0).padStart(2)}km | floor ${String(n.floorKes).padStart(5)} market ${n.marketLowKes}-${n.marketHighKes} | NOW ${n.priceKes ?? "review"} (${n.decision})` + (s ? ` | SCHEDULED ${s.priceKes ?? "review"} ${o.scheduledWindow}` : ""));
}

# Lueri distance-based pricing model

Status: engine, tests, migration and quote function are **additive and not yet wired into booking or payment**.
Nothing in production changes until the quote function is deployed and the payment flow is pointed at it.

## What exists today
- `get_delivery_price(pickup_text, dropoff_text)` prices by text route and falls back to `awaiting_quote`. Its definition is not in this repo.
- Geocoding (`location_landmarks`, LocationIQ) is used for confirmation maps only. It never touches price.

## The problem the model solves
A rider based in the CBD does Karen -> Westlands as three legs: CBD -> Karen (empty), Karen -> Westlands (loaded), Westlands -> back to town (empty).
Bolt, Uber and Little dispatch the nearest driver, so their empty leg is short. Ours is not. Pricing only the loaded leg loses money on every far job.

## How a price is built
`quoteOptions()` in `supabase/functions/_shared/pricing-engine.ts`:
1. **Two start points:** CBD and Kariobangi South. The rider starts at the base nearest the pickup and finishes at the base nearest the drop-off. Routing gives km and minutes for start -> pickup -> drop-off -> end.
2. Billable km = empty leg + loaded leg + `returnShare` (50%) of the return leg.
3. Minutes = routing time x bike factor x Nairobi traffic (peak 1.6-2.0, midday 1.2, Sunday 0.9, rain x1.3) x `conditionsMultiplier` + stop time.
4. **Road conditions:** set `conditionsMultiplier` in `pricing_config` by hand (1.3 for protests, closures, flooding). Pickups from 20:00 to 06:00 carry a 15% safety surcharge.
5. Cost = fuel + wear + rider time + extras + overhead. Floor = cost / (1 - margin - payment fee - risk). Price = max(floor, a point near the bottom of the market band, minimum). Express adds 15%.
6. **True cost first, then wisdom:** "dispatch now" is always priced at true cost. For far jobs (over 12 km loaded) or when "now" needs manual review, a second option is offered: a **scheduled midday window (11:00-15:00)**. The rider can combine jobs (less empty return) and avoids peak traffic. It is shown only if it saves at least KES 50.
7. Decision: `auto`, `review` (manual quote, uses the existing awaiting_quote path) or `decline` (over 35 km loaded). Review triggers when the floor is more than 1.35x the market high, or load > 30 kg.

## Verified facts vs assumptions
| Input | Value | Status |
|---|---|---|
| Super petrol, Nairobi | KES 226.96/L (15 Nov-14 Dec 2026, up from ~184.52 a year earlier). Next EPRA review 14 Dec | Verified, update monthly in `pricing_config` |
| Bike fuel economy | 38 km/L | Assumption |
| Wear (tyres, chain, oil, service) | KES 4/km | Assumption |
| Rider/owner time | KES 250/hour | Same figure already in `price-floor.ts`. Yours to confirm |
| Overhead, payment fee, risk | 25 KES, 2.5%, 5% | Same defaults as `price-floor.ts` |
| Target margin | 25% | Assumption |
| Return-leg share | 50% | Assumption: half of return trips find backhaul |
| Traffic multipliers | see above | Assumption |
| Market band | low = 120 + 28/km, high = 150 + 45/km (loaded km) | Fitted to published ranges below, not to live app quotes |

## Competitor benchmarks (public sources, check dates)
- Same-day Nairobi courier: KES 300-600 standard, 500-800 express (courier guide, 2026).
- Short intra-zone motorbike delivery from KES 150-250 (Shukiri). Boda passenger fares: Westlands-CBD 5 km KES 250-350.
- Uber Connect launched in 2020 at KES 55 base + 14/km + 1/min. **Stale**: fuel is about 23% higher than a year ago, so do not use it as a current price.
- Bolt Send and Little also run parcel services. No current public tariffs found. Treat them as unknown until you get real quotes.
- Car fares CBD -> Karen are KES 1,100-2,200, which is a different product from a boda parcel.

Action: once a month, request quotes for 5 sample routes in Bolt, Uber and Little (and Sendy) and refit `marketRange()`.

## Scenarios (engine defaults, Tuesday, straight-line x 1.4 estimates from approximate coordinates, so use for direction only)
| Job | Start base | Cost floor | Market band | Now | Scheduled midday |
|---|---|---|---|---|---|
| CBD -> Westlands, 11:00 | CBD | 281 | 209-293 | 290 | none |
| CBD -> Upper Hill, 11:00 | CBD | 226 | 175-239 | 230 | none |
| Pipeline -> CBD, 11:00 | Kariobangi South | 762 | 495-753 | 770 | none |
| Eastleigh -> Roysambu, 11:00 | CBD | 727 | 415-624 | 730 | none |
| Westlands -> Karen, 11:00 | CBD | 1,045 | 619-952 | 1,050 | 920 |
| Karen -> Westlands, 11:00 | CBD | 1,265 | 619-952 | 1,270 | none |
| Karen -> Westlands, 17:30 | CBD | 1,556 | 619-952 | manual review | 1,250 |
| Karen -> Westlands, 21:00 | CBD | 1,168 | 619-952 | 1,350 (night surcharge) | 1,250 |

## What this means commercially
1. **Far jobs are a dispatch problem, not a pricing problem.** With a rider already near Karen, the same job quotes about 790 instead of 1,270. Competitors win far jobs because their riders are already nearby. You plan to recruit outer-area riders later, once you find people you truly trust.
2. **Where you win:** CBD, Eastleigh, River Road, Industrial Area, Upper Hill and the inner ring. Your base is an advantage there.
3. **Current public prices are likely below cost** under these assumptions. A KES 100 CBD hop loses roughly KES 50-60 unless 3+ are batched per hour. Documents at KES 200 are close to break-even. Decide deliberately whether those are loss leaders.
4. **Outer zones (Karen, Ruaka etc.):** urgent jobs carry the true cost, and the scheduled midday window is the cheaper option. The east side (Thika Road, Embakasi, Eastleigh) is closer to your Kariobangi South start.
5. **Do not enter a price war.** Compete on trust, check-and-confirm errands, bulk pickups, proof of delivery and M-Pesa, which apps do not do.

## Calibration
Record real km, minutes, fuel and extras in `cost_actuals` for the first 50 jobs, then refit fuel economy, wear, stop minutes, return share and traffic multipliers.

## Rollout (staged, each step reviewed)
1. Merge this PR (inert). Apply the migration on a Supabase **branch** first.
2. Deploy `delivery-quote`, set `LOCATIONIQ_API_KEY` and `LUERI_BASES` (the real Kariobangi South coordinates: the defaults are approximate). Compare 20 quotes with real jobs (shadow mode).
3. Wire the booking UI and `delivery-payment-initiate` to charge `distance_quotes.price_kes` by `quote_id`, falling back to the old route table.
4. Only then change the public rate card and Lucy's price copy.

## Known limits
- Edge function is syntax-checked only, not run against live LocationIQ or Supabase.
- The directions endpoint is OSRM-style car routing. Boda time is approximated by a factor.
- No live traffic data: time uses fixed time-of-day multipliers plus your manual conditions switch. Real job durations in `cost_actuals` will beat paid traffic data within a month or two.
- Multi-stop batching, round trips and partner-rider payouts are not modelled yet.

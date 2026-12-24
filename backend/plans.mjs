// Song Genre Finder's approved pricing contract (read_plan("pricing.md")),
// shared by /api/pay/plan, the checkout mapping and the offline harness.
// purchasable stays false while sales are paused (freeFirstLaunch); the plan
// shapes and amounts here are the mapping the checkout must charge with.
export const PLAN_TIERS = [
  { tier_id: "free", name: "Free", price_usd: 0, period: "month", songs_per_month: 5, files_per_run: 1, csv_export: false, purchasable: false },
  { tier_id: "pro", name: "Pro", price_usd: 9, intro_price_usd: 4.5, period: "month", songs_per_month: 150, files_per_run: 10, csv_export: true, purchasable: false },
  { tier_id: "studio", name: "Studio", price_usd: 20, intro_price_usd: 10, period: "month", songs_per_month: 600, files_per_run: 50, csv_export: true, seats: 3, purchasable: false },
  { tier_id: "pro-annual", name: "Pro yearly", price_usd: 90, period: "year", songs_per_month: 150, files_per_run: 10, csv_export: true, purchasable: false },
  { tier_id: "studio-annual", name: "Studio yearly", price_usd: 198, period: "year", songs_per_month: 600, files_per_run: 50, csv_export: true, seats: 3, purchasable: false },
  { tier_id: "pass-14", name: "14-Day Pass", price_usd: 7, period: "once", songs_per_pass: 60, pass_days: 14, files_per_run: 10, csv_export: true, purchasable: false },
  { tier_id: "pack-50", name: "50 Songs", price_usd: 10, period: "once", songs_per_pack: 50, files_per_run: 10, csv_export: true, purchasable: false },
];

export function planByTierId(tierId) {
  return PLAN_TIERS.find((plan) => plan.tier_id === tierId) ?? null;
}

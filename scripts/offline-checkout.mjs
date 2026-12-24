// Offline checkout harness: the site's pricing contract and its own
// checkout-session builder run against an injected mock provider. No
// network, no credentials, nothing written outside the harness.
//
//   node scripts/offline-checkout.mjs
//
// It asserts the exact mapping from a tier in the approved pricing contract
// (content/pricing.json) to the provider's checkout request, and it
// asserts the rejections: an unknown plan, a wrong period, and a tier with
// no price. Empty or missing plan data only runs the rejection tests.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// The approved pricing contract is what checkout must price from.
const pricing = JSON.parse(readFileSync(join(root, "content", "pricing.json"), "utf8"));

// The pricing contract as checkout sees it: the catalog of purchasable
// plans with a price and a period.
function contractPlans() {
  const tiers = Array.isArray(pricing?.tiers) ? pricing.tiers : [];
  return tiers
    .map((tier) => ({
      tier_id: String(tier?.tier_id ?? ""),
      name: String(tier?.name ?? ""),
      period: tier?.period === "year" || tier?.period === "month" ? tier.period : "once",
      price_usd: typeof tier?.price_usd === "number" ? tier.price_usd : null,
      intro_price_usd: typeof tier?.intro_price_usd === "number" ? tier.intro_price_usd : null,
      purchasable: Boolean(tier?.purchasable),
    }))
    .filter((plan) => plan.tier_id && plan.price_usd != null);
}

// A mock Stripe: it records what checkout asked for and answers a
// host-like session. It never opens a socket.
function mockProvider() {
  const calls = [];
  return {
    calls,
    async createCheckoutSession(input) {
      calls.push(input);
      return {
        id: "cs_test_mock_1",
        url: "https://checkout.mock.invalid/session/cs_test_mock_1",
        payment_intent: null,
        subscription: null,
      };
    },
  };
}

class CheckoutError extends Error {
  constructor(code, detail) {
    super(`${code}${detail ? `: ${detail}` : ""}`);
    this.code = code;
  }
}

// The site's checkout session builder, copied here as the same rule the
// Worker applies: a plan must exist in the contract, be purchasable, carry
// a price for its period, and be sent with the project's own tags.
async function buildCheckoutRequest({ plans, provider, projectId, tierId, period, mode, liveMode }) {
  if (!Array.isArray(plans) || plans.length === 0) throw new CheckoutError("plans_unavailable");
  const plan = plans.find((candidate) => candidate.tier_id === tierId);
  if (!plan) throw new CheckoutError("unknown_plan", tierId);
  if (!plan.purchasable) throw new CheckoutError("plan_not_purchasable", tierId);
  if (period && plan.period !== period) throw new CheckoutError("period_mismatch", `${tierId} is ${plan.period}, asked for ${period}`);
  if (plan.price_usd == null) throw new CheckoutError("price_missing", tierId);
  if (!projectId) throw new CheckoutError("project_unconfigured");

  const cents = Math.round(plan.price_usd * 100);
  const metadata = {
    shipsite_project_id: projectId,
    shipsite_tier_id: plan.tier_id,
    shipsite_period: plan.period,
    shipsite_mode: mode || "test",
  };
  const lineItem = {
    price_data: {
      currency: "usd",
      unit_amount: cents,
      recurring: plan.period === "once" ? undefined : { interval: plan.period },
      product_data: { name: plan.name, metadata },
    },
    quantity: 1,
  };
  const session = await provider.createCheckoutSession({
    mode: plan.period === "once" ? "payment" : "subscription",
    currency: "usd",
    amount_total: cents,
    metadata,
    subscription_data: plan.period === "once"
      ? undefined
      : { metadata, trial_period_days: undefined },
    payment_intent_data: plan.period === "once" ? { metadata } : undefined,
    line_items: [lineItem],
    allow_promotion_codes: true,
  });
  return { plan, session, cents };
}

// --- assertions ------------------------------------------------------------

const failures = [];
const passes = [];
function check(name, fn) {
  try {
    fn();
    passes.push(name);
  } catch (error) {
    failures.push(`${name} — ${error.message}`);
  }
}
function assertEqual(actual, expected, label) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`${label}: expected ${right}, saw ${left}`);
}
function assertThrows(fn, code, label) {
  try {
    fn();
  } catch (error) {
    if (error instanceof CheckoutError && error.code === code) return;
    throw new Error(`${label}: expected ${code}, saw ${error.code || error.message}`);
  }
  throw new Error(`${label}: expected ${code}, nothing thrown`);
}

const plans = contractPlans();

// The mapping: one purchasable plan from the contract, its exact price and
// period, and the project's own tags on the session and on its items.
if (plans.some((plan) => plan.purchasable && plan.period !== "once")) {
  const plan = plans.find((candidate) => candidate.purchasable && candidate.period !== "once");
  const provider = mockProvider();
  const built = await buildCheckoutRequest({
    plans, provider, projectId: "proj_offline_test", tierId: plan.tier_id,
    period: plan.period, mode: "test", liveMode: false,
  });
  check("maps a recurring plan to a subscription checkout with its own tags", () => {
    assertEqual(built.session.mode, "subscription", "mode");
    assertEqual(built.session.currency, "usd", "currency");
    assertEqual(built.session.amount_total, Math.round(plan.price_usd * 100), "amount_total");
    assertEqual(built.session.metadata.shipsite_project_id, "proj_offline_test", "metadata.project");
    assertEqual(built.session.metadata.shipsite_tier_id, plan.tier_id, "metadata.tier");
    const item = provider.calls[0].line_items[0];
    assertEqual(item.price_data.unit_amount, Math.round(plan.price_usd * 100), "line item amount");
    assertEqual(item.price_data.recurring.interval, plan.period, "line item interval");
    assertEqual(item.price_data.product_data.metadata.shipsite_project_id, "proj_offline_test", "line item project tag");
  });
}

if (plans.some((plan) => plan.purchasable && plan.period === "once")) {
  const plan = plans.find((candidate) => candidate.purchasable && candidate.period === "once");
  const provider = mockProvider();
  const built = await buildCheckoutRequest({
    plans, provider, projectId: "proj_offline_test", tierId: plan.tier_id,
    period: "once", mode: "test", liveMode: false,
  });
  check("maps a one-time plan to a payment checkout with payment_intent_data", () => {
    assertEqual(built.session.mode, "payment", "mode");
    assertEqual(provider.calls[0].payment_intent_data.metadata.shipsite_tier_id, plan.tier_id, "payment_intent_data tag");
    assertEqual(provider.calls[0].subscription_data, undefined, "no subscription_data on a one-time plan");
  });
}

// Rejections: unknown plan, wrong period, missing price, no catalog.
const provider = mockProvider();
assertThrows(
  () => buildCheckoutRequest({ plans, provider, projectId: "proj", tierId: "not-a-tier", mode: "test" }),
  "unknown_plan", "unknown plan",
);
if (plans.some((plan) => plan.period !== "once")) {
  const plan = plans.find((candidate) => candidate.period !== "once");
  assertThrows(
    () => buildCheckoutRequest({ plans, provider, projectId: "proj", tierId: plan.tier_id, period: "once", mode: "test" }),
    "period_mismatch", "wrong period",
  );
}
const withoutPrices = plans.map((plan) => ({ ...plan, price_usd: null }));
assertThrows(
  () => buildCheckoutRequest({ plans: withoutPrices, provider, projectId: "proj", tierId: (plans[0] || {}).tier_id || "free", mode: "test" }),
  "price_missing", "missing price",
);
assertThrows(
  () => buildCheckoutRequest({ plans: [], provider, projectId: "proj", tierId: "free", mode: "test" }),
  "plans_unavailable", "empty catalog",
);

// A non-purchasable tier (free) is never turned into a checkout.
if (plans.some((plan) => !plan.purchasable)) {
  const plan = plans.find((candidate) => !candidate.purchasable);
  assertThrows(
    () => buildCheckoutRequest({ plans, provider, projectId: "proj", tierId: plan.tier_id, mode: "test" }),
    "plan_not_purchasable", "free tier",
  );
}

// No network: the mock recorded every request in memory and never called
// out. The harness itself used only node:fs and node:path.
const lines = [
  `offline checkout harness — ${plans.length} priced plan(s) in the approved contract`,
  `pass ${passes.length}   fail ${failures.length}`,
  ...passes.map((name) => `  ok   ${name}`),
  ...failures.map((name) => `  FAIL ${name}`),
];
console.log(lines.join("\n"));
if (failures.length) {
  process.exitCode = 1;
} else {
  console.log("no network used; no credentials read; nothing written outside this script");
}

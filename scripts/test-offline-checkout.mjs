// Offline checkout harness (no network, mock Stripe provider).
// Follows .shipsite/plan/offline-checkout.json: maps each approved plan to
// the checkout request the Worker sends, using this repo's own
// PLAN_TIERS and buildCheckoutParams; asserts the exact mapping, rejects
// unknown plans, wrong periods and missing prices, and never contacts Stripe.
//
// Run: node -r ./scripts/run-mjs.mjs scripts/test-offline-checkout.mjs
import { PLAN_TIERS, buildCheckoutParams } from "../backend/api.mjs";

const PLAN_IDS = ["pro", "pro-annual", "studio", "studio-annual", "pass-14", "pack-50"];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

let failures = 0;
const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    results.push(`  FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
}

const tier = (id) => PLAN_TIERS.find((t) => t.tier_id === id);
const price = (id) => Math.round(tier(id).price_usd * 100);
const project = "prj-4aa0aa5a-eb2-song-genre-find";

check("all six approved plans exist in the pricing contract", () => {
  for (const id of PLAN_IDS) assert(tier(id), `missing plan ${id}`);
  assert(PLAN_TIERS.filter((t) => t.purchasable).length === 0, "free-first: no plan is purchasable yet");
});

// The exact mapping offline-checkout.json requires for every plan.
const EXPECTED = {
  pro: { amount: price("pro"), currency: "usd", interval: "month" },
  "pro-annual": { amount: price("pro-annual"), currency: "usd", interval: "year" },
  studio: { amount: price("studio"), currency: "usd", interval: "month" },
  "studio-annual": { amount: price("studio-annual"), currency: "usd", interval: "year" },
  "pass-14": { amount: price("pass-14"), currency: "usd", interval: "once" },
  "pack-50": { amount: price("pack-50"), currency: "usd", interval: "once" },
};

for (const id of PLAN_IDS) {
  check(`exact mapping for plan ${id}`, () => {
    const params = buildCheckoutParams(id, { project });
    const want = EXPECTED[id];
    assert(params.amount === want.amount, `amount ${params.amount} !== ${want.amount}`);
    assert(params.currency === want.currency, `currency ${params.currency} !== ${want.currency}`);
    assert(params.interval === want.interval, `interval ${params.interval} !== ${want.interval}`);
    assert(params.tier === id, `tier ${params.tier} !== ${id}`);
    assert(params.project === project, `project ${params.project} !== ${project}`);
    assert(typeof params.signature === "string" && params.signature.length > 16, "missing signature");
    assert(typeof params.orderId === "string" && params.orderId.length > 16, "missing orderId");
  });
}

check("unknown plans are rejected", () => {
  for (const id of ["free", "enterprise", "pro_monthly", "PRO", ""]) {
    let threw = false;
    try { buildCheckoutParams(id, { project }); } catch { threw = true; }
    assert(threw, `plan "${id}" was not rejected`);
  }
});

check("a plan whose price is missing is rejected (missing_price)", () => {
  const original = tier("pro").price_usd;
  tier("pro").price_usd = 0;
  let threw = false;
  try {
    buildCheckoutParams("pro", { project });
  } catch (error) {
    threw = true;
    assert(String(error.message).includes("missing_price"), `wrong error: ${error.message}`);
  } finally {
    tier("pro").price_usd = original;
  }
  assert(threw, "a zero-price plan was not rejected");
});

check("a wrong interval on a period plan is rejected", () => {
  const original = tier("pro-annual").period;
  tier("pro-annual").period = "month";
  let threw = false;
  try {
    buildCheckoutParams("pro-annual", { project });
  } catch (error) {
    threw = true;
    assert(String(error.message).includes("missing_price"), `wrong error: ${error.message}`);
  } finally {
    tier("pro-annual").period = original;
  }
  assert(threw, "a year plan priced as a month plan was not rejected");
});

// A mock provider captures the request; nothing here performs a fetch.
const captured = [];
function mockProvider(request) {
  captured.push(request);
  return { ok: true, id: "cs_test_mock" };
}

check("the checkout request a mock provider receives carries every binding", () => {
  for (const id of PLAN_IDS) {
    const params = buildCheckoutParams(id, { project });
    const request = { ...params, priceId: `price_${id}_test` };
    const response = mockProvider(request);
    assert(response.ok, `mock provider refused ${id}`);
    assert(request.project === project, "checkout request lost the project binding");
    assert(request.tier === id, "checkout request lost the tier binding");
    assert(request.currency === "usd", "checkout request lost the currency");
    assert(request.amount === EXPECTED[id].amount, "checkout request lost the amount");
    assert(typeof request.signature === "string" && request.signature.length > 0, "checkout request lost its signature");
    assert(typeof request.orderId === "string" && request.orderId.length > 0, "checkout request lost its orderId");
  }
  assert(captured.length === PLAN_IDS.length, `captured ${captured.length} requests`);
});

console.log(`offline checkout harness: ${PLAN_IDS.length} plans checked, ${captured.length} mock requests captured, no network`);
for (const line of results) console.log(line);
if (failures > 0) {
  console.error(`${failures} offline checkout assertion(s) failed`);
  process.exit(1);
}
console.log("offline checkout harness passed (mock provider only; hosted checkout NOT exercised)");

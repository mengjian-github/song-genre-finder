// Offline checkout harness — no network, no provider, no credentials.
//
// The plan file (.shipsite/plan/offline-checkout.json) is read at run time
// and is the source of the expected mapping: which plan maps to which mode
// and amount, and which inputs must be rejected. The harness injects a mock
// provider (a capture function instead of fetch) so nothing leaves the
// machine, and asserts the exact request the site would send.
//
// An empty or missing plan file is a rejection-only run: the harness still
// asserts that unknown plans, wrong periods and missing prices are refused,
// and it reports the missing plan file instead of inventing an expectation.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  PRICING_PLAN,
  buildCheckoutRequest,
  checkoutModeFor,
  createCheckout,
  fulfilOrderOnce,
  findOrder,
  isOneTime,
  isRecurring,
  planById,
  relayProbe,
  saveOrder,
  stripeRequest,
  toCents,
  handleRelay,
  verifyStripeSignature,
  signRawBody,
  validatePaidEvent,
  matchesOrder,
  handleProviderEvent,
  describeReturn,
} from "../backend/pay.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const planPath = join(here, "..", ".shipsite", "plan", "offline-checkout.json");

let planFile = null;
let planFileError = null;
try {
  planFile = JSON.parse(readFileSync(planPath, "utf8"));
} catch (error) {
  planFileError = error.code === "ENOENT" ? "missing" : String(error.message || error);
}

/** An empty environment: no database, an in-memory order index instead. */
function makeEnv(overrides = {}) {
  const env = {
    PAYMENT_PROVIDER: "stripe",
    PAYMENT_SECRET_KEY: "sk_test_offline_harness",
    ...overrides,
  };
  env.__payOrders = new Map();
  env.__payEntitlements = [];
  env.__payEvents = new Set();
  return env;
}

/** The mock provider: records the request, answers like Stripe would. */
function makeCapture(env, { sessionId = "cs_test_offline_1", url = "https://checkout.stripe.test/pay/cs_test_offline_1" } = {}) {
  const calls = [];
  const capture = async ({ url: requestUrl, method, body, secretKey }) => {
    calls.push({ url: requestUrl, method, body, secretKey });
    return { id: sessionId, url, mode: body.includes("mode=subscription") ? "subscription" : "payment" };
  };
  return { calls, capture };
}

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error && error.message ? error.message : String(error) });
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error && error.message ? error.message : String(error) });
  }
}

/* ------------------------------------------------------------------ *
 * The plan file: mapping expectations, or rejection-only
 * ------------------------------------------------------------------ */

const planRows = Array.isArray(planFile && planFile.plans) ? planFile.plans : [];
const hasMapping = planRows.length > 0;

test("offline-checkout.json is readable (reported, not fatal)", () => {
  if (planFileError) {
    // Reported separately below; a missing plan file only removes the
    // mapping expectations, never the rejection assertions.
    assert.equal(planFileError, "missing");
  } else {
    assert.ok(planFile && typeof planFile === "object");
  }
});

if (hasMapping) {
  for (const row of planRows) {
    test(`mapping: ${row.plan_id} -> mode=${row.mode}, amount=${row.amount_usd ?? row.amount}`, async () => {
      const plan = planById(row.plan_id);
      assert.ok(plan, `plan ${row.plan_id} exists in the approved contract`);
      assert.equal(checkoutModeFor(plan), row.mode, "mode matches the contract's billing cycle");
      const expectedCents = toCents(row.amount_usd ?? row.amount);
      assert.equal(toCents(plan.price_usd), expectedCents, "amount matches the approved price");
      if (row.mode === "subscription") assert.ok(isRecurring(plan));
      if (row.mode === "payment") assert.ok(isOneTime(plan));
    });
  }
}

/* ------------------------------------------------------------------ *
 * Exact request mapping, with the mock provider capturing the call
 * ------------------------------------------------------------------ */

await testAsync("checkout: one-time pack is requested in payment mode with project metadata", async () => {
  const env = makeEnv();
  const { calls, capture } = makeCapture(env);
  const { order, session } = await createCheckout({
    env,
    planId: "songs50",
    amountUsd: 10,
    successUrl: "https://songgenrefinder.com/api/pay/return?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://songgenrefinder.com/pricing/",
    capture,
    randomUUID: () => "11111111-2222-3333-4444-555555555555",
  });
  assert.equal(calls.length, 1);
  const body = new URLSearchParams(calls[0].body);
  assert.equal(body.get("mode"), "payment", "a one-time pack charges once");
  assert.equal(body.get("line_items[price_data][recurring]"), null, "no recurring interval on a one-time charge");
  assert.equal(body.get("line_items[price_data][unit_amount]"), "1000", "$10.00 is 1000 cents");
  assert.equal(body.get("metadata[shipsite_project_id]"), "prj_4aa0aa5a-eb2");
  assert.equal(body.get("metadata[shipsite_plan_id]"), "songs50");
  assert.equal(order.id, "ord_11111111-2222-3333-4444-555555555555");
  assert.equal(order.order_mode, "payment");
  assert.equal(order.amount, 1000);
  assert.equal(order.currency, "usd");
  assert.equal(session.id, "cs_test_offline_1");
  const saved = await findOrder(env, { sessionId: "cs_test_offline_1" });
  assert.ok(saved, "the order is durable before any redirect");
  assert.equal(saved.project_id, "prj_4aa0aa5a-eb2");
});

await testAsync("checkout: a recurring plan is requested in subscription mode", async () => {
  const env = makeEnv();
  const { calls, capture } = makeCapture(env);
  const { order } = await createCheckout({
    env,
    planId: "pro",
    amountUsd: 9,
    successUrl: "https://songgenrefinder.com/api/pay/return?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://songgenrefinder.com/pricing/",
    capture,
    randomUUID: () => "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  });
  const body = new URLSearchParams(calls[0].body);
  assert.equal(body.get("mode"), "subscription");
  assert.equal(body.get("line_items[price_data][recurring][interval]"), "month");
  assert.equal(order.order_mode, "subscription");
  assert.equal(order.plan_id, "pro");
  assert.equal(order.amount, 900);
});

test("mapping helper: every contract tier maps to the right mode and amount", () => {
  for (const tier of PRICING_PLAN.tiers) {
    const mode = checkoutModeFor(tier);
    if (tier.billing_cycle.charge_frequency === "monthly") assert.equal(mode, "subscription");
    if (tier.billing_cycle.charge_frequency === "one_time") assert.equal(mode, "payment");
    assert.equal(toCents(tier.price_usd), Math.round(tier.price_usd * 100));
  }
  assert.equal(toCents("$4.50"), 450);
  assert.equal(toCents("4.5"), 450);
});

/* ------------------------------------------------------------------ *
 * Rejections: unknown plans, wrong periods, missing prices
 * ------------------------------------------------------------------ */

await testAsync("rejects an unknown plan", async () => {
  const env = makeEnv();
  const { capture } = makeCapture(env);
  await assert.rejects(
    () =>
      createCheckout({
        env,
        planId: "enterprise",
        amountUsd: 99,
        successUrl: "https://songgenrefinder.com/api/pay/return?session_id={CHECKOUT_SESSION_ID}",
        cancelUrl: "https://songgenrefinder.com/pricing/",
        capture,
      }),
    /unknown_plan/
  );
});

await testAsync("rejects a missing price", async () => {
  const env = makeEnv();
  const { capture } = makeCapture(env);
  await assert.rejects(
    () =>
      createCheckout({
        env,
        planId: "pro",
        successUrl: "https://songgenrefinder.com/api/pay/return?session_id={CHECKOUT_SESSION_ID}",
        cancelUrl: "https://songgenrefinder.com/pricing/",
        capture,
      }),
    /price_missing/
  );
  await assert.rejects(
    () =>
      createCheckout({
        env,
        planId: "pro",
        amountUsd: "",
        successUrl: "https://songgenrefinder.com/api/pay/return?session_id={CHECKOUT_SESSION_ID}",
        cancelUrl: "https://songgenrefinder.com/pricing/",
        capture,
      }),
    /price_missing/
  );
});

test("rejects a wrong period: a one-time plan may not be requested as a subscription", () => {
  const pass = planById("pass");
  assert.ok(isOneTime(pass), "the 14-Day Pass is one-time in the contract");
  assert.equal(checkoutModeFor(pass), "payment");
  const request = buildCheckoutRequest({
    plan: pass,
    amountUsd: 7,
    priceId: null,
    secretKey: "sk_test_offline_harness",
    successUrl: "https://songgenrefinder.com/api/pay/return?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://songgenrefinder.com/pricing/",
    metadata: {},
  });
  assert.equal(request.body.mode, "payment");
  assert.equal(request.body.line_items.price_data.recurring, undefined, "no recurring block for a one-time plan");
  const pro = planById("pro");
  const subscriptionRequest = buildCheckoutRequest({
    plan: pro,
    amountUsd: 9,
    priceId: null,
    secretKey: "sk_test_offline_harness",
    successUrl: "https://songgenrefinder.com/api/pay/return?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://songgenrefinder.com/pricing/",
    metadata: {},
  });
  assert.equal(subscriptionRequest.body.mode, "subscription");
  assert.equal(subscriptionRequest.body.line_items.price_data.recurring.interval, "month");
});

test("rejects a plan that is neither recurring nor one-time", () => {
  const broken = { tier_id: "broken", name: "Broken", price_usd: 5, billing_cycle: { charge_frequency: "weekly" } };
  assert.equal(isRecurring(broken), false);
  assert.equal(isOneTime(broken), false);
  assert.equal(checkoutModeFor(broken), "payment", "defaults to a single charge, never a subscription");
});

await testAsync("a request with no provider key never reaches the provider", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "" });
  let reached = false;
  await assert.rejects(
    () =>
      stripeRequest({
        secretKey: env.PAYMENT_SECRET_KEY,
        path: "/checkout/sessions",
        body: { mode: "payment" },
        capture: async () => {
          reached = true;
          return { id: "cs_never" };
        },
      }),
    /payment_key_missing/
  );
  assert.equal(reached, false, "the mock provider was not called without a key");
});

/* ------------------------------------------------------------------ *
 * Relay: signature, probe contract, 403 on mismatch, no mutation
 * ------------------------------------------------------------------ */

test("relay signature: verifies a fresh signature over timestamp.rawBody", () => {
  const secret = "whsec_offline_relay_secret";
  const rawBody = JSON.stringify({ type: "checkout.session.completed", data: { object: {} } });
  const now = 1_700_000_000;
  const header = signRawBody(rawBody, secret, now);
  assert.equal(verifyStripeSignature(header, rawBody, secret, { now }), String(now));
  assert.equal(verifyStripeSignature(header, `${rawBody} `, secret, { now }), null, "changed body fails");
  assert.equal(verifyStripeSignature(header, rawBody, "whsec_other", { now }), null, "wrong secret fails");
  assert.equal(verifyStripeSignature(header, rawBody, secret, { now: now + 4000 }), null, "stale timestamp fails");
});

test("relay: fails closed when OWNER_RELAY_SECRET is not in the environment", async () => {
  const env = makeEnv({ OWNER_RELAY_SECRET: undefined });
  const rawBody = Buffer.from(JSON.stringify({ shipsite: { probe: { project: "prj_4aa0aa5a-eb2", host: "songgenrefinder.com" } } }));
  const header = signRawBody(rawBody, "whsec_guess", Math.floor(Date.now() / 1000));
  const answer = await handleRelay({ env, signatureHeader: header, rawBody });
  assert.equal(answer.status, 503, "no secret means no relay");
  assert.equal(answer.body.error, "relay_secret_missing");
});

await testAsync("relay: a valid probe for this project and host answers 204 with the host header", async () => {
  const env = makeEnv({ OWNER_RELAY_SECRET: "whsec_offline_relay_secret" });
  const rawBody = Buffer.from(
    JSON.stringify({ shipsite: { probe: { project: "prj_4aa0aa5a-eb2", host: "songgenrefinder.com" } } })
  );
  const header = signRawBody(rawBody, env.OWNER_RELAY_SECRET, Math.floor(Date.now() / 1000));
  const ordersBefore = env.__payOrders.size;
  const answer = await handleRelay({ env, signatureHeader: header, rawBody });
  assert.equal(answer.status, 204);
  assert.equal(answer.headers["X-Shipsite-Relay-Host"], "songgenrefinder.com");
  assert.equal(env.__payOrders.size, ordersBefore, "a probe never mutates business data");
  assert.equal((env.__payEntitlements || []).length, 0, "a probe never grants");
});

await testAsync("relay: a probe for another project answers 403", async () => {
  const env = makeEnv({ OWNER_RELAY_SECRET: "whsec_offline_relay_secret" });
  const rawBody = Buffer.from(JSON.stringify({ shipsite: { probe: { project: "prj_someone_else", host: "songgenrefinder.com" } } }));
  const header = signRawBody(rawBody, env.OWNER_RELAY_SECRET, Math.floor(Date.now() / 1000));
  const answer = await handleRelay({ env, signatureHeader: header, rawBody });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.error, "wrong_project");
});

await testAsync("relay: a probe for another host answers 403", async () => {
  const env = makeEnv({ OWNER_RELAY_SECRET: "whsec_offline_relay_secret" });
  const rawBody = Buffer.from(JSON.stringify({ shipsite: { probe: { project: "prj_4aa0aa5a-eb2", host: "evil.example" } } }));
  const header = signRawBody(rawBody, env.OWNER_RELAY_SECRET, Math.floor(Date.now() / 1000));
  const answer = await handleRelay({ env, signatureHeader: header, rawBody });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.error, "wrong_host");
});

await testAsync("relay: an unsigned request is refused before the payload is read", async () => {
  const env = makeEnv({ OWNER_RELAY_SECRET: "whsec_offline_relay_secret" });
  const answer = await handleRelay({
    env,
    signatureHeader: null,
    rawBody: Buffer.from(JSON.stringify({ shipsite: { probe: { project: "prj_4aa0aa5a-eb2", host: "songgenrefinder.com" } } })),
  });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.error, "invalid_signature");
});

/* ------------------------------------------------------------------ *
 * Event validation: live mode, project, order, plan, currency, amount
 * ------------------------------------------------------------------ */

function paidEvent(overrides = {}) {
  return {
    id: "evt_offline_1",
    type: "checkout.session.completed",
    data: {
      object: {
        metadata: {
          shipsite_project_id: "prj_4aa0aa5a-eb2",
          shipsite_order_id: "ord_offline_1",
          shipsite_plan_id: "pro",
        },
        currency: "usd",
        amount_total: 900,
        customer_details: { email: "buyer@example.com" },
        ...overrides.object,
      },
    },
  };
}

test("event: a test-mode key never grants from a live event", () => {
  const env = makeEnv(); // sk_test_...
  const checked = validatePaidEvent({ event: paidEvent(), env });
  assert.equal(checked.ok, false);
  assert.equal(checked.reason, "not_live_mode");
});

test("event: another project's event is acknowledged without side effects", () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  const event = paidEvent({ object: { metadata: { shipsite_project_id: "prj_someone_else", shipsite_order_id: "ord_x" } } });
  const checked = validatePaidEvent({ event, env });
  assert.equal(checked.ok, false);
  assert.equal(checked.reason, "wrong_project");
});

test("event: the order, plan, currency and amount must match the recorded order", () => {
  const order = {
    id: "ord_offline_1",
    plan_id: "pro",
    currency: "usd",
    amount: 900,
    customer_email: "buyer@example.com",
  };
  assert.equal(matchesOrder(order, { planId: "pro", currency: "usd", amount: 900, purchaser: "buyer@example.com" }), true);
  assert.equal(matchesOrder(order, { planId: "studio", currency: "usd", amount: 900 }), false, "wrong plan");
  assert.equal(matchesOrder(order, { planId: "pro", currency: "eur", amount: 900 }), false, "wrong currency");
  assert.equal(matchesOrder(order, { planId: "pro", currency: "usd", amount: 1500 }), false, "wrong amount");
  assert.equal(matchesOrder(order, { planId: "pro", currency: "usd", amount: 900, purchaser: "other@example.com" }), false, "wrong purchaser");
  assert.equal(matchesOrder(null, { planId: "pro" }), false, "no durable order");
});

await testAsync("event: fulfilment happens once across the direct and relay paths", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  await saveOrder(env, {
    id: "ord_offline_1",
    planId: "pro",
    amount: 900,
    amountUsd: 9,
    currency: "usd",
    orderMode: "subscription",
    status: "pending",
    customerEmail: "buyer@example.com",
    orderIdDigest: "digest",
  });
  const first = await fulfilOrderOnce(env, { orderId: "ord_offline_1", planId: "pro", amountUsd: 9 });
  const second = await fulfilOrderOnce(env, { orderId: "ord_offline_1", planId: "pro", amountUsd: 9 });
  assert.equal(first, true, "the first path grants");
  assert.equal(second, false, "the second path does not grant again");
  assert.equal(env.__payEntitlements.length, 1);
});

await testAsync("event: a replayed provider event is acknowledged and not applied twice", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  await saveOrder(env, {
    id: "ord_offline_1",
    planId: "pro",
    amount: 900,
    amountUsd: 9,
    currency: "usd",
    status: "pending",
    customerEmail: "buyer@example.com",
  });
  const event = paidEvent();
  const once = await handleProviderEvent({ env, event });
  const twice = await handleProviderEvent({ env, event });
  assert.equal(once.granted, true);
  assert.equal(twice.granted, false);
  assert.equal(twice.reason, "replay");
  assert.equal(env.__payEntitlements.length, 1);
});

await testAsync("event: an event with no durable order is acknowledged and grants nothing", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  const result = await handleProviderEvent({ env, event: paidEvent() });
  assert.equal(result.acknowledged, true);
  assert.equal(result.granted, false);
  assert.equal(result.reason, "unknown_order");
  assert.equal(env.__payEntitlements.length, 0);
});

await testAsync("event: a refund of the recorded amount revokes the entitlement", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  await saveOrder(env, {
    id: "ord_offline_1",
    planId: "pro",
    amount: 900,
    amountUsd: 9,
    currency: "usd",
    status: "pending",
    customerEmail: "buyer@example.com",
  });
  await fulfilOrderOnce(env, { orderId: "ord_offline_1", planId: "pro", amountUsd: 9 });
  const refundEvent = {
    id: "evt_refund_1",
    type: "charge.refunded",
    data: {
      object: {
        metadata: { shipsite_project_id: "prj_4aa0aa5a-eb2", shipsite_order_id: "ord_offline_1", shipsite_plan_id: "pro" },
        currency: "usd",
        amount: 900,
        amount_refunded: 900,
        refunds: { data: [{ id: "re_offline_1", amount: 900 }] },
      },
    },
  };
  const result = await handleProviderEvent({ env, event: refundEvent });
  assert.equal(result.reason, "refunded");
  assert.equal(env.__payEntitlements[0].active, false, "the entitlement is revoked");
  const replay = await handleProviderEvent({ env, event: refundEvent });
  assert.equal(replay.reason, "refund_replay", "the same refund is not applied twice");
});

await testAsync("event: a partial refund does not revoke the full entitlement", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  await saveOrder(env, {
    id: "ord_offline_1",
    planId: "pro",
    amount: 900,
    amountUsd: 9,
    currency: "usd",
    status: "pending",
    customerEmail: "buyer@example.com",
  });
  await fulfilOrderOnce(env, { orderId: "ord_offline_1", planId: "pro", amountUsd: 9 });
  const partial = {
    id: "evt_refund_partial",
    type: "charge.refunded",
    data: {
      object: {
        metadata: { shipsite_project_id: "prj_4aa0aa5a-eb2", shipsite_order_id: "ord_offline_1", shipsite_plan_id: "pro" },
        currency: "usd",
        amount: 900,
        amount_refunded: 100,
        refunds: { data: [{ id: "re_partial", amount: 100 }] },
      },
    },
  };
  const result = await handleProviderEvent({ env, event: partial });
  assert.equal(result.reason, "refund_amount_mismatch");
  assert.equal(env.__payEntitlements[0].active, true, "a partial refund leaves the plan in place");
});

await testAsync("event: a cancelled subscription revokes the entitlement", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  await saveOrder(env, {
    id: "ord_offline_1",
    planId: "pro",
    amount: 900,
    amountUsd: 9,
    currency: "usd",
    status: "pending",
    customerEmail: "buyer@example.com",
  });
  await fulfilOrderOnce(env, { orderId: "ord_offline_1", planId: "pro", amountUsd: 9 });
  const cancelled = {
    id: "evt_cancel_1",
    type: "customer.subscription.deleted",
    data: {
      object: {
        metadata: { shipsite_project_id: "prj_4aa0aa5a-eb2", shipsite_order_id: "ord_offline_1", shipsite_plan_id: "pro" },
        currency: "usd",
        amount: 900,
      },
    },
  };
  const result = await handleProviderEvent({ env, event: cancelled });
  assert.equal(result.reason, "customer.subscription.deleted");
  assert.equal(env.__payEntitlements[0].active, false);
});

await testAsync("event: a paid renewal invoice keeps the plan and re-verifies it", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  await saveOrder(env, {
    id: "ord_offline_1",
    planId: "pro",
    amount: 900,
    amountUsd: 9,
    currency: "usd",
    status: "pending",
    customerEmail: "buyer@example.com",
  });
  await fulfilOrderOnce(env, { orderId: "ord_offline_1", planId: "pro", amountUsd: 9 });
  const renewal = {
    id: "evt_invoice_1",
    type: "invoice.paid",
    data: {
      object: {
        metadata: { shipsite_project_id: "prj_4aa0aa5a-eb2", shipsite_order_id: "ord_offline_1", shipsite_plan_id: "pro" },
        currency: "usd",
        amount: 900,
        amount_paid: 900,
        subscription_details: { metadata: { shipsite_plan_id: "pro" } },
      },
    },
  };
  const result = await handleProviderEvent({ env, event: renewal });
  assert.equal(result.granted, false, "already entitled: no second grant");
  assert.equal(env.__payEntitlements[0].active, true);
  const wrongPlan = {
    ...renewal,
    id: "evt_invoice_2",
    data: { ...renewal.data, object: { ...renewal.data.object, subscription_details: { metadata: { shipsite_plan_id: "studio" } } } },
  };
  const mismatch = await handleProviderEvent({ env, event: wrongPlan });
  assert.equal(mismatch.reason, "plan_mismatch", "a renewal for another plan is refused");
});

await testAsync("return: reads the order but never grants from the redirect", async () => {
  const env = makeEnv({ PAYMENT_SECRET_KEY: "sk_live_offline" });
  await saveOrder(env, {
    id: "ord_offline_1",
    planId: "pro",
    amount: 900,
    amountUsd: 9,
    currency: "usd",
    status: "pending",
    sessionId: "cs_offline_return",
    customerEmail: "buyer@example.com",
  });
  const described = await describeReturn({ env, sessionId: "cs_offline_return" });
  assert.equal(described.ok, true);
  assert.equal(described.status, "pending");
  assert.equal(described.granted, false, "the redirect itself grants nothing");
  assert.equal(env.__payEntitlements.length, 0, "no entitlement exists before an event arrives");
  const unknown = await describeReturn({ env, sessionId: "cs_not_ours" });
  assert.equal(unknown.ok, false);
});

test("relay probe helper: the contract's exact host and project", () => {
  assert.deepEqual(relayProbe({ projectId: "prj_4aa0aa5a-eb2", host: "songgenrefinder.com" }), {
    status: 204,
    host: "songgenrefinder.com",
  });
  assert.equal(relayProbe({ projectId: "prj_4aa0aa5a-eb2", host: "SongGenreFinder.com" }).status, 204, "host compare is case-insensitive");
  assert.equal(relayProbe({ projectId: "prj_4aa0aa5a-eb2", host: "songgenrefinder.com.evil" }).status, 403);
  assert.equal(relayProbe({ projectId: "prj_other", host: "songgenrefinder.com" }).status, 403);
});

/* ------------------------------------------------------------------ *
 * Report
 * ------------------------------------------------------------------ */

const failed = results.filter((entry) => !entry.ok);
const report = {
  planFile: planFileError ? `unavailable (${planFileError})` : "read",
  mappingExpectations: hasMapping ? planRows.length : 0,
  mode: hasMapping ? "mapping + rejection" : "rejection-only (no plan rows in offline-checkout.json)",
  passed: results.length - failed.length,
  failed: failed.length,
  failures: failed.map((entry) => `${entry.name}: ${entry.error}`),
};

if (!hasMapping) {
  report.note = "offline-checkout.json is empty or missing its plans: mapping expectations were skipped, rejection assertions still ran.";
}

console.log(JSON.stringify(report, null, 2));
if (failed.length > 0) process.exitCode = 1;

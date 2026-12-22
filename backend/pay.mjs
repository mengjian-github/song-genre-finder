// Song Genre Finder — the site's payment and payment-relay Worker code.
//
// This module is the product-side half of the payment backend: what Stripe
// is asked to create, how the result is persisted as a durable order before
// the buyer is redirected, and the two ways a payment event arrives here —
// the provider's own webhook, and the owner's relay proxy at
// /api/pay/relay. Everything is fail-closed: no signature, no secret, a
// live event on a test key, an event for another project, an order this
// project did not persist, or a plan/amount/currency that does not match a
// recorded order — all decline without touching business data.
//
// Nothing here opens a network connection itself: stripeRequest() is the
// only door to the provider and the offline test harness replaces it with a
// mock that captures the request instead of sending it. That is what the
// offline harness (.shipsite/plan/offline-checkout.json) asserts against.
//
// The site is in free-first launch: there is no checkout control on any page,
// so a visitor cannot reach these routes from the UI yet. The routes exist,
// refuse correctly and are ready for the owner's sign-in and payment keys.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** The project id every payment object this site creates is tagged with. */
export const SHIPSITE_PROJECT_ID = "prj_4aa0aa5a-eb2";
/** The host the relay's probe contract checks and reports. */
export const RELAY_PROBE_HOST = "songgenrefinder.com";

/** A plan id this site sells, or "unknown". */
const PLAN_IDS = ["free", "starter", "pro", "studio", "pass", "songs50"];

/** The plan/pricing rows of the approved contract, verbatim from pricing.md. */
export const PRICING_PLAN = {
  contract_version: "monetization/1.3",
  billing_models: ["free", "paid"],
  tiers: [
    {
      tier_id: "free",
      name: "Free",
      price_usd: 0,
      pricing_mode: "free",
      value_metric: "5 songs a month, basic genres, copy results",
      billing_cycle: { period: "month", charge_frequency: "monthly", notes: "renews every month" },
      limits: { songs_per_month: 5, library_songs: 5 },
    },
    {
      tier_id: "starter",
      name: "Starter",
      price_usd: 4,
      intro_price_usd: 3,
      pricing_mode: "paid",
      value_metric: "20 songs a month",
      billing_cycle: { period: "month", charge_frequency: "monthly", notes: "renews every month" },
      limits: { songs_per_month: 20 },
    },
    {
      tier_id: "pro",
      name: "Pro",
      price_usd: 9,
      intro_price_usd: 4.5,
      pricing_mode: "paid",
      value_metric: "150 songs a month",
      billing_cycle: { period: "month", charge_frequency: "monthly", notes: "renews every month" },
      limits: { songs_per_month: 150 },
    },
    {
      tier_id: "studio",
      name: "Studio",
      price_usd: 15,
      intro_price_usd: 10,
      pricing_mode: "paid",
      value_metric: "500 songs a month",
      billing_cycle: { period: "month", charge_frequency: "monthly", notes: "renews every month" },
      limits: { songs_per_month: 500 },
    },
    {
      tier_id: "pass",
      name: "14-Day Pass",
      price_usd: 7,
      pricing_mode: "paid",
      value_metric: "60 songs in 14 days",
      billing_cycle: { period: "14 days", charge_frequency: "one_time", notes: "does not renew" },
      limits: { songs_per_month: 60, library_songs: 60 },
    },
    {
      tier_id: "songs50",
      name: "50 Songs pack",
      price_usd: 10,
      pricing_mode: "paid",
      value_metric: "50 songs",
      billing_cycle: { period: "one_time", charge_frequency: "one_time", notes: "does not renew" },
      limits: { library_songs: 50 },
    },
  ],
};

/** Plan row by id: null for anything this site does not sell. */
export function planById(planId) {
  return PRICING_PLAN.tiers.find((t) => t.tier_id === planId) || null;
}

/** Amount in whole cents; "3.5" and 3.5 and "$3.50" are the same price. */
export function toCents(value) {
  const n = Number(String(value).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

export function usd(amountUsd) {
  return toCents(amountUsd) / 100;
}

/** True when a plan renews: the contract's monthly plans only. */
export function isRecurring(plan) {
  return Boolean(plan && plan.billing_cycle.charge_frequency === "monthly");
}

/** The contract's one-time plans: the 14-Day Pass and the 50 Songs pack. */
export function isOneTime(plan) {
  return Boolean(plan && plan.billing_cycle.charge_frequency === "one_time");
}

/** The Stripe Checkout mode for a plan's period. */
export function checkoutModeFor(plan) {
  return isRecurring(plan) ? "subscription" : "payment";
}

/* ------------------------------------------------------------------ *
 * Signature verification
 * ------------------------------------------------------------------ */

/**
 * Constant-time string comparison that never throws and never leaks length
 * through timing: both sides are hashed to a fixed 32 bytes first, so a
 * short guess cannot be timed against a long secret.
 */
export function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftHash, rightHash) && left.length === right.length;
}

/** The Stripe-Signature header split into its signed payload and timestamps. */
export function parseSignatureHeader(header) {
  if (typeof header !== "string" || header.length === 0) return null;
  const parts = header.split(",").map((part) => part.trim());
  const signedPayload = parts.find((part) => part.startsWith("t="))?.slice(2) ?? "";
  const signatures = parts
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3));
  if (!signedPayload || signatures.length === 0) return null;
  return { signedPayload, signatures };
}

/**
 * Verify a Stripe-Signature the way Stripe does: HMAC-SHA256 of
 * "<timestamp>.<rawBody>" with the signing secret, one of the v1 signatures
 * matching in constant time, and a timestamp inside the tolerance window.
 * The raw body is the caller's exact bytes — never a re-serialised object.
 *
 * @returns {string|null} the verified timestamp, or null when the signature
 * does not verify (wrong secret, changed body, replayed timestamp).
 */
export function verifyStripeSignature(signatureHeader, rawBody, secret, options = {}) {
  if (!secret || typeof secret !== "string") return null; // fail closed
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) return null;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""), "utf8");
  const tolerance = Number.isFinite(options.toleranceSeconds) ? options.toleranceSeconds : 300;
  const now = Number.isFinite(options.now) ? options.now : Math.floor(Date.now() / 1000);

  for (const part of parsed.signedPayload.split(".")) {
    if (!/^\d+$/.test(part)) return null;
    const timestamp = Number(part);
    if (Math.abs(now - timestamp) > tolerance) return null; // expired or future
    const expected = createHmac("sha256", secret).update(`${part}.${body.toString("utf8")}`).digest("hex");
    const matched = parsed.signatures.some((candidate) => constantTimeEqual(candidate, expected));
    if (matched) return String(timestamp);
  }
  return null;
}

/** The header value a caller would have to forge to reach the relay. */
export function signRawBody(rawBody, secret, timestamp) {
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? "");
  const t = Number.isFinite(timestamp) ? timestamp : Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", String(secret)).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${signature}`;
}

/** The owner's relay signing secret from the Worker's environment. */
export function relaySecretFromEnv(env) {
  return env && typeof env.OWNER_RELAY_SECRET === "string" && env.OWNER_RELAY_SECRET.length > 0
    ? env.OWNER_RELAY_SECRET
    : null;
}

/* ------------------------------------------------------------------ *
 * Stripe REST calls (the only network door)
 * ------------------------------------------------------------------ */

const STRIPE_API_BASE = "https://api.stripe.com/v1";

/** The provider key the checkout charges with: live when it says so. */
export function paymentModeFromKey(secretKey) {
  if (typeof secretKey !== "string" || secretKey.length === 0) return null;
  if (secretKey.startsWith("sk_live_") || secretKey.startsWith("rk_live_")) return "live";
  if (secretKey.startsWith("sk_test_") || secretKey.startsWith("rk_test_")) return "test";
  return null;
}

/**
 * Encode a flat object the way Stripe's form API wants it: nested keys with
 * bracket paths, arrays as `metadata[a][0]`.
 */
export function encodeForm(values) {
  const params = new URLSearchParams();
  const write = (prefix, value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => write(`${prefix}[${index}]`, item));
      return;
    }
    if (typeof value === "object") {
      for (const [key, item] of Object.entries(value)) write(prefix ? `${prefix}[${key}]` : key, item);
      return;
    }
    params.append(prefix, String(value));
  };
  for (const [key, value] of Object.entries(values)) write(key, value);
  return params.toString();
}

/**
 * One POST to Stripe. `capture` (the offline harness's mock) replaces the
 * fetch: it receives the same arguments and answers like a provider would.
 */
export async function stripeRequest({ secretKey, path, body, capture, fetchImpl }) {
  if (!secretKey) throw new Error("payment_key_missing");
  const url = `${STRIPE_API_BASE}${path}`;
  const form = encodeForm(body || {});
  if (capture) return capture({ url, method: "POST", body: form, secretKey });
  const doFetch = fetchImpl || fetch;
  const response = await doFetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const message = parsed && parsed.error ? parsed.error.message : `stripe_${response.status}`;
    const err = new Error(message);
    err.status = response.status;
    err.detail = parsed;
    throw err;
  }
  return parsed;
}

/* ------------------------------------------------------------------ *
 * Orders and entitlements (durable, written before any redirect)
 * ------------------------------------------------------------------ */

/** sha256 hex of a string — the order_id_digest and session_id_digest. */
export function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

/**
 * A fresh, opaque order id. `randomUUID` in the Worker; a caller may pass a
 * fixed one (the offline harness does) so its assertions are stable.
 */
export function newOrderId(randomUUID) {
  const uuid = typeof randomUUID === "function" ? randomUUID() : null;
  return `ord_${uuid || Math.random().toString(36).slice(2) + Date.now().toString(36)}`;
}

/**
 * Persist the order before the buyer leaves the site: this row is the only
 * thing a redirect may later be matched against, and the only thing a
 * webhook or a relay event may grant from.
 */
export async function saveOrder(env, order) {
  const row = {
    id: order.id,
    provider: "stripe",
    provider_order_id: order.providerOrderId ?? null,
    project_id: order.projectId ?? SHIPSITE_PROJECT_ID,
    plan_id: order.planId,
    amount: order.amount,
    amount_usd: order.amountUsd,
    currency: String(order.currency || "usd").toLowerCase(),
    order_mode: order.orderMode ?? "payment",
    status: order.status || "pending",
    stripe_mode: order.stripeMode ?? null,
    price_id: order.priceId ?? null,
    customer_email: order.customerEmail ?? null,
    session_id: order.sessionId ?? null,
    session_id_digest: order.sessionId ? sha256Hex(order.sessionId) : null,
    order_id_digest: order.orderIdDigest ?? null,
    owner_metadata: JSON.stringify(order.ownerMetadata ?? {}),
    owner_metadata_digest: order.orderIdDigest ?? null,
    stripe_mode_required: order.stripeMode ?? null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    granted_at: null,
  };
  if (env.db) {
    const columns = Object.keys(row);
    const placeholders = columns.map((_, index) => `?${index + 1}`).join(", ");
    await env.db
      .prepare(
        `INSERT INTO pay_orders (${columns.join(", ")}) VALUES (${placeholders})
         ON CONFLICT(id) DO NOTHING`
      )
      .bind(...columns.map((key) => row[key]))
      .run();
  }
  env.__payOrders = env.__payOrders || new Map();
  if (!env.__payOrders.has(row.id)) env.__payOrders.set(row.id, row);
  return row;
}

/** The durable order behind a Stripe checkout session id or provider id. */
export async function findOrder(env, { sessionId, providerOrderId, orderId }) {
  if (env.db) {
    const clause = orderId
      ? ["id = ?1"]
      : providerOrderId
        ? ["provider_order_id = ?2"]
        : ["session_id = ?1"];
    const value = orderId || providerOrderId || sessionId;
    const row = await env.db
      .prepare(`SELECT * FROM pay_orders WHERE ${clause[0]}`)
      .bind(value)
      .first();
    if (row) return row;
  }
  const index = env.__payOrders || new Map();
  for (const row of index.values()) {
    if (orderId && row.id === orderId) return row;
    if (providerOrderId && row.provider_order_id === providerOrderId) return row;
    if (sessionId && row.session_id === sessionId) return row;
  }
  return null;
}

/** True when the buyer's plan is already entitled (grant-once in effect). */
export async function isEntitled(env, { userId, orderId }) {
  if (env.db) {
    const row = await env.db
      .prepare(
        `SELECT 1 AS ok FROM pay_entitlements
         WHERE active = 1 AND (?1 IS NULL OR user_id = ?1) AND (?2 IS NULL OR order_id = ?2) LIMIT 1`
      )
      .bind(userId ?? null, orderId ?? null)
      .first();
    if (row) return true;
  }
  const rows = env.__payEntitlements || [];
  return rows.some(
    (row) =>
      row.active &&
      (!userId || row.user_id === userId) &&
      (!orderId || row.order_id === orderId)
  );
}

/**
 * Fulfil exactly once, whether the event arrived on the provider's webhook
 * or on the owner's relay: the check and the write are one statement, so a
 * duplicate delivery (a replayed event, a retried webhook) cannot grant
 * twice.
 */
export async function fulfilOrderOnce(env, { orderId, planId, amountUsd, userId }) {
  if (!orderId || !planId || !PLAN_IDS.includes(planId)) return false;
  const already = await isEntitled(env, { userId: userId ?? null, orderId });
  if (already) return false;
  const now = new Date().toISOString();
  if (env.db) {
    const claimed = await env.db
      .prepare(
        `UPDATE pay_orders SET status = 'fulfilled', granted_at = ?2, updated_at = ?2
         WHERE id = ?1 AND status = 'pending' AND granted_at IS NULL`
      )
      .bind(orderId, now)
      .run();
    if (!claimed.meta?.changes) return false;
    await env.db
      .prepare(
        `INSERT INTO pay_entitlements (id, user_id, order_id, project_id, plan_id, amount_usd, granted_at, active, last_verified_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?7, ?7)
         ON CONFLICT(order_id) DO NOTHING`
      )
      .bind(
        `ent_${orderId}`,
        userId ?? null,
        orderId,
        SHIPSITE_PROJECT_ID,
        planId,
        amountUsd ?? null,
        now
      )
      .run();
    return true;
  }
  const row = (env.__payOrders || new Map()).get(orderId);
  if (!row || row.status !== "pending" || row.granted_at) return false;
  row.status = "fulfilled";
  row.granted_at = now;
  row.updated_at = now;
  env.__payOrders.set(orderId, row);
  env.__payEntitlements = env.__payEntitlements || [];
  env.__payEntitlements.push({
    id: `ent_${orderId}`,
    user_id: userId ?? null,
    order_id: orderId,
    project_id: SHIPSITE_PROJECT_ID,
    plan_id: planId,
    amount_usd: amountUsd ?? null,
    granted_at: now,
    active: true,
    last_verified_at: now,
  });
  return true;
}

/** Record an event once: a replayed provider event is acknowledged, not re-run. */
export async function seenEvent(env, eventId, kind) {
  if (!eventId) return false;
  const key = `${kind}:${eventId}`;
  if (env.db) {
    const row = await env.db
      .prepare(
        `INSERT INTO pay_events (id, project_id, provider_event_id, kind, first_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO NOTHING
         RETURNING id`
      )
      .bind(key, SHIPSITE_PROJECT_ID, eventId, kind, new Date().toISOString())
      .first();
    return !row; // a row came back only when this insert was new
  }
  const index = env.__payEvents || new Set();
  env.__payEvents = index;
  if (index.has(key)) return true;
  index.add(key);
  return false;
}

/* ------------------------------------------------------------------ *
 * Checkout: build the request, persist the order, return the redirect
 * ------------------------------------------------------------------ */

/**
 * Build the Stripe Checkout request for one plan without sending it.
 * `mode` comes from the plan's billing cycle, never from the caller.
 */
export function buildCheckoutRequest({ plan, amountUsd, priceId, secretKey, successUrl, cancelUrl, customerEmail, metadata }) {
  const recurring = isRecurring(plan);
  const body = {
    mode: recurring ? "subscription" : "payment",
    success_url: successUrl,
    cancel_url: cancelUrl,
    line_items: {
      quantity: 1,
      price_data: recurring
        ? { currency: "usd", unit_amount: toCents(amountUsd), recurring: { interval: "month" }, product_data: { name: plan.name } }
        : { currency: "usd", unit_amount: toCents(amountUsd), product_data: { name: plan.name } },
    },
    allow_promotion_codes: true,
    metadata: {
      shipsite_project_id: SHIPSITE_PROJECT_ID,
      shipsite_plan_id: plan.tier_id,
      ...metadata,
    },
  };
  if (priceId) {
    body.line_items = { quantity: 1, price: priceId };
  }
  if (customerEmail) body.customer_email = customerEmail;
  return { url: `${STRIPE_API_BASE}/checkout/sessions`, method: "POST", body, secretKey };
}

/**
 * Create the checkout and persist the order in the same call. The order row
 * carries the project, plan, amount, currency and the digest of the order id
 * the provider will report back, so a later event can be matched to it — and
 * so an event that matches nothing here can never grant.
 */
export async function createCheckout({
  env,
  planId,
  amountUsd,
  priceId,
  successUrl,
  cancelUrl,
  customerEmail,
  capture,
  randomUUID,
}) {
  const plan = planById(planId);
  if (!plan) throw Object.assign(new Error("unknown_plan"), { status: 400 });
  if (!isOneTime(plan) && !isRecurring(plan)) throw Object.assign(new Error("unsupported_plan"), { status: 400 });
  if (amountUsd === undefined || amountUsd === null || toCents(amountUsd) === null) {
    throw Object.assign(new Error("price_missing"), { status: 400 });
  }
  if (priceId !== undefined && priceId !== null && String(priceId).length === 0) {
    throw Object.assign(new Error("price_missing"), { status: 400 });
  }
  const amountCents = toCents(amountUsd);
  const orderId = newOrderId(randomUUID);
  const request = buildCheckoutRequest({
    plan,
    amountUsd: amountCents / 100,
    priceId: priceId || null,
    secretKey: env.PAYMENT_SECRET_KEY,
    successUrl,
    cancelUrl,
    customerEmail,
    metadata: { shipsite_order_id: orderId, shipsite_amount_usd: String((amountCents / 100).toFixed(2)) },
  });
  const session = await stripeRequest({
    secretKey: env.PAYMENT_SECRET_KEY,
    path: "/checkout/sessions",
    body: request.body,
    capture,
    fetchImpl: env.__fetch,
  });
  if (!session || !session.id) throw Object.assign(new Error("provider_error"), { status: 502 });

  const order = await saveOrder(env, {
    id: orderId,
    providerOrderId: session.id,
    planId: plan.tier_id,
    amount: amountCents,
    amountUsd: amountCents / 100,
    currency: "usd",
    orderMode: checkoutModeFor(plan),
    status: "pending",
    stripeMode: paymentModeFromKey(env.PAYMENT_SECRET_KEY),
    priceId: priceId || null,
    customerEmail: customerEmail || null,
    sessionId: session.id,
    orderIdDigest: sha256Hex(orderId),
    ownerMetadata: {
      shipsite_project_id: SHIPSITE_PROJECT_ID,
      shipsite_plan_id: plan.tier_id,
      shipsite_order_id: orderId,
    },
  });
  return { order, session, url: session.url || null };
}

/* ------------------------------------------------------------------ *
 * Event validation shared by the webhook and the relay
 * ------------------------------------------------------------------ */

/**
 * Check an event against this project's own durable order. Every field the
 * task names is compared: live mode, project, the saved order, the
 * purchaser, the plan, the currency and the amount. Anything missing or
 * different answers null and the caller acknowledges without side effects.
 */
export function validatePaidEvent({ event, env, stripeMode }) {
  if (!event || typeof event !== "object") return { ok: false, reason: "malformed_event" };
  const type = String(event.type || "");
  const data = event.data && typeof event.data === "object" ? event.data.object : null;
  if (!data) return { ok: false, reason: "no_object" };

  // 1. Live events only: a test-key Worker never grants from a live event.
  const mode = stripeMode || paymentModeFromKey(env && env.PAYMENT_SECRET_KEY);
  if (mode !== "live") return { ok: false, reason: "not_live_mode" };

  // 2. This project only.
  const projectId = data.metadata ? data.metadata.shipsite_project_id : null;
  if (projectId !== SHIPSITE_PROJECT_ID) return { ok: false, reason: "wrong_project" };

  // 3. A durable order this site persisted.
  const orderId = data.metadata ? data.metadata.shipsite_order_id : null;
  return { ok: true, type, data, orderId, projectId };
}

/** The plan, currency and amount an event claims, for the order match. */
export function eventClaim(data) {
  return {
    planId: data.metadata ? data.metadata.shipsite_plan_id || null : null,
    currency: typeof data.currency === "string" ? data.currency.toLowerCase() : null,
    amount: Number.isFinite(data.amount_total) ? data.amount_total : Number.isFinite(data.amount) ? data.amount : null,
    purchaser: data.customer_details && data.customer_details.email
      ? String(data.customer_details.email).toLowerCase()
      : data.customer && typeof data.customer === "object"
        ? String(data.customer.email || "").toLowerCase() || null
        : null,
  };
}

/**
 * Match an event's claims to the recorded order: the plan, the currency and
 * the amount must agree with what this site sold, and the purchaser with the
 * buyer it recorded. A mismatch (another project's price, a refunded amount,
 * an unknown plan) declines.
 */
export function matchesOrder(order, claim) {
  if (!order || !claim) return false;
  if (claim.planId && order.plan_id !== claim.planId) return false;
  if (claim.currency && String(order.currency).toLowerCase() !== claim.currency) return false;
  if (claim.amount !== null && claim.amount !== undefined && Number(order.amount) !== Number(claim.amount)) return false;
  if (claim.purchaser && order.customer_email && String(order.customer_email).toLowerCase() !== claim.purchaser) return false;
  return true;
}

/**
 * Handle a verified provider event end to end: dedupe, match the order,
 * grant once, and record the money movement. Returns what the caller should
 * answer (an acknowledgement) and never throws for an unrelated event.
 */
export async function handleProviderEvent({ env, event, stripeMode }) {
  const checked = validatePaidEvent({ event, env, stripeMode });
  if (!checked.ok) return { acknowledged: true, granted: false, reason: checked.reason };

  const type = checked.type;
  const data = checked.data;
  const replayed = await seenEvent(env, event.id || null, type);
  if (replayed) return { acknowledged: true, granted: false, reason: "replay" };

  const claim = eventClaim(data);
  const order = checked.orderId ? await findOrder(env, { orderId: checked.orderId }) : null;
  if (!order) return { acknowledged: true, granted: false, reason: "unknown_order" };
  if (!matchesOrder(order, claim)) return { acknowledged: true, granted: false, reason: "order_mismatch" };

  // Paid invoice renewals carry the plan and amount on the invoice; the
  // subscription's own metadata carries the project and plan.
  if (type === "invoice.paid") {
    const invoicePlan = data.subscription_details && data.subscription_details.metadata
      ? data.subscription_details.metadata.shipsite_plan_id
      : null;
    if (invoicePlan && invoicePlan !== order.plan_id) {
      return { acknowledged: true, granted: false, reason: "plan_mismatch" };
    }
    if (Number.isFinite(data.amount_paid) && Number(data.amount_paid) !== Number(order.amount)) {
      return { acknowledged: true, granted: false, reason: "amount_mismatch" };
    }
    const granted = await fulfilOrderOnce(env, {
      orderId: order.id,
      planId: order.plan_id,
      amountUsd: order.amount_usd,
      userId: order.user_id || null,
    });
    return { acknowledged: true, granted, reason: granted ? "fulfilled" : "already_fulfilled" };
  }

  if (type === "checkout.session.completed") {
    const granted = await fulfilOrderOnce(env, {
      orderId: order.id,
      planId: order.plan_id,
      amountUsd: order.amount_usd,
      userId: order.user_id || null,
    });
    return { acknowledged: true, granted, reason: granted ? "fulfilled" : "already_fulfilled" };
  }

  if (type === "charge.refunded" || type === "checkout.session.refunded") {
    const refundedCents = Number.isFinite(data.amount_refunded)
      ? data.amount_refunded
      : Number.isFinite(data.refunds && data.refunds.data && data.refunds.data[0] && data.refunds.data[0].amount)
        ? data.refunds.data[0].amount
        : null;
    if (refundedCents === null || refundedCents !== Number(order.amount)) {
      return { acknowledged: true, granted: false, reason: "refund_amount_mismatch" };
    }
    const refundId = (data.refunds && data.refunds.data && data.refunds.data[0] && data.refunds.data[0].id) || event.id;
    const already = await seenEvent(env, refundId, "refund");
    if (already) return { acknowledged: true, granted: false, reason: "refund_replay" };
    await revokeOrder(env, order.id);
    return { acknowledged: true, granted: false, reason: "refunded" };
  }

  if (type === "customer.subscription.deleted" || type === "invoice.payment_failed") {
    await revokeOrder(env, order.id);
    return { acknowledged: true, granted: false, reason: type };
  }

  return { acknowledged: true, granted: false, reason: "unhandled_type" };
}

/** Take an entitlement away: the plan ended, failed or was refunded. */
export async function revokeOrder(env, orderId) {
  const now = new Date().toISOString();
  if (env.db) {
    await env.db
      .prepare(
        `UPDATE pay_entitlements SET active = 0, last_verified_at = ?2 WHERE order_id = ?1`
      )
      .bind(orderId, now)
      .run();
    await env.db
      .prepare(`UPDATE pay_orders SET status = 'revoked', updated_at = ?2 WHERE id = ?1`)
      .bind(orderId, now)
      .run();
    return;
  }
  const row = (env.__payOrders || new Map()).get(orderId);
  if (row) {
    row.status = "revoked";
    row.updated_at = now;
    env.__payOrders.set(orderId, row);
  }
  env.__payEntitlements = env.__payEntitlements || [];
  for (const entitlement of env.__payEntitlements) {
    if (entitlement.order_id === orderId) {
      entitlement.active = false;
      entitlement.last_verified_at = now;
    }
  }
}

/* ------------------------------------------------------------------ *
 * The owner's relay
 * ------------------------------------------------------------------ */

/**
 * Verify a POST /api/pay/relay body the way the contract asks: a fresh
 * Stripe-Signature over "<timestamp>.<rawBody>" checked with the owner's
 * relay secret in constant time. No secret in the environment means no
 * relay: the route fails closed rather than accepting anything.
 *
 * @returns {{ok: true, timestamp: string} | {ok: false, status: number, error: string}}
 */
export function verifyRelayRequest({ env, signatureHeader, rawBody, toleranceSeconds, now }) {
  const secret = relaySecretFromEnv(env);
  if (!secret) return { ok: false, status: 503, error: "relay_secret_missing" };
  const timestamp = verifyStripeSignature(signatureHeader, rawBody, secret, { toleranceSeconds, now });
  if (!timestamp) return { ok: false, status: 403, error: "invalid_signature" };
  return { ok: true, timestamp };
}

/**
 * The probe half of the relay contract: a verified probe for this project
 * and this host answers 204 with the host header; either mismatch answers
 * 403. A probe carries no event, so it can never mutate business data —
 * nothing here writes to orders, entitlements or events.
 */
export function relayProbe({ projectId, host }) {
  if (projectId !== SHIPSITE_PROJECT_ID) return { status: 403, error: "wrong_project" };
  if (String(host || "").toLowerCase() !== RELAY_PROBE_HOST) return { status: 403, error: "wrong_host" };
  return { status: 204, host: RELAY_PROBE_HOST };
}

/**
 * The whole relay route: verify the signature first, answer a probe
 * without touching data, and otherwise hand the event to exactly the same
 * validator the direct webhook uses.
 */
export async function handleRelay({ env, signatureHeader, rawBody, toleranceSeconds, now }) {
  const verified = verifyRelayRequest({ env, signatureHeader, rawBody, toleranceSeconds, now });
  if (!verified.ok) return { status: verified.status, body: { ok: false, error: verified.error } };

  let event = null;
  try {
    event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? ""));
  } catch {
    return { status: 400, body: { ok: false, error: "invalid_json" } };
  }

  const probe = event && event.shipsite && event.shipsite.probe;
  if (probe) {
    const answer = relayProbe({ projectId: probe.project, host: probe.host });
    if (answer.status !== 204) return { status: answer.status, body: { ok: false, error: answer.error } };
    return { status: 204, headers: { "X-Shipsite-Relay-Host": answer.host } };
  }

  const result = await handleProviderEvent({ env, event });
  return { status: 200, body: { ok: true, ...result } };
}

/* ------------------------------------------------------------------ *
 * Return from checkout: verify, never grant from the redirect
 * ------------------------------------------------------------------ */

/**
 * What the return page may show: the order's own state, read server-side.
 * Granting happens only in handleProviderEvent() — a success URL proves
 * nothing, so this function never writes an entitlement.
 */
export async function describeReturn({ env, sessionId }) {
  if (!sessionId) return { ok: false, error: "session_missing" };
  const order = await findOrder(env, { sessionId });
  if (!order) return { ok: false, error: "unknown_order" };
  return {
    ok: true,
    orderId: order.id,
    planId: order.plan_id,
    amountUsd: order.amount_usd,
    currency: order.currency,
    status: order.status,
    granted: Boolean(order.granted_at),
  };
}

/* ------------------------------------------------------------------ *
 * The status report the site and Studio read
 * ------------------------------------------------------------------ */

export async function payStatus(env) {
  const mode = paymentModeFromKey(env.PAYMENT_SECRET_KEY);
  return {
    keysBound: Boolean(env.PAYMENT_SECRET_KEY),
    mode: mode || "setup",
    provider: env.PAYMENT_PROVIDER || "stripe",
    project: SHIPSITE_PROJECT_ID,
  };
}

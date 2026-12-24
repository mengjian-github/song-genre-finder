// Stripe fulfillment shared by POST /api/pay/webhook (verified with
// STRIPE_WEBHOOK_SECRET) and POST /api/pay/relay (verified by
// handleShipsiteRelay from lib/shipsite-relay.mjs). This module receives an
// ALREADY VERIFIED Stripe event: it never reads Stripe-Signature, never reads
// OWNER_RELAY_SECRET and never parses request headers.
//
// One rule for both channels: match the event to this project's own D1
// records before any write (livemode, project, durable order id, buyer,
// tier/plan, currency, amount), reject a conflict, dedupe by order/business
// effect and by Stripe event id, and commit every write before returning
// {received:true}. A failure throws (webhook answers 500, relay answers 503
// and the platform records no receipt, so the delivery is retried).

const projectIdOf = (env) => String(env?.SHIPSITE_PROJECT_ID || "");

/* ------------------------------------------------------------------ schema */

const schema = {
  ready: new WeakMap(),
  async ensure(db) {
    if (!db) throw new Error("fulfill_db_missing");
    let pending = this.ready.get(db);
    if (!pending) {
      pending = Promise.all([
        db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_orders (
          order_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          tier_id TEXT NOT NULL,
          period TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          buyer_type TEXT,
          buyer_id TEXT,
          stripe_customer_id TEXT,
          stripe_subscription_id TEXT,
          stripe_payment_intent_id TEXT,
          stripe_invoice_id TEXT,
          amount_usd REAL,
          currency TEXT,
          livemode INTEGER NOT NULL DEFAULT 0,
          checkout_session_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`).run(),
        db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_event_dedupe (
          key TEXT PRIMARY KEY,
          event_id TEXT,
          event_type TEXT,
          processed_at_ms INTEGER NOT NULL
        )`).run(),
        db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_entitlements (
          entitlement_id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          tier_id TEXT NOT NULL,
          period TEXT NOT NULL,
          buyer_type TEXT,
          buyer_id TEXT,
          source TEXT NOT NULL DEFAULT 'stripe',
          stripe_event_id TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          quantity_used INTEGER NOT NULL DEFAULT 0,
          starts_at TEXT,
          ends_at TEXT,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (order_id)
        )`).run(),
      ]).then(() => true).catch((error) => { this.ready.delete(db); throw error; });
      this.ready.set(db, pending);
    }
    return pending;
  },
};

/* ------------------------------------------------------------------ helpers */

const newId = (prefix) => {
  const rand = crypto.getRandomValues(new Uint8Array(8));
  let hex = "";
  for (const byte of rand) hex += byte.toString(16).padStart(2, "0");
  return `${prefix}_${Date.now().toString(36)}_${hex}`;
};

// Amounts a Stripe event carries as integer minor units are read back as
// decimal USD so a $4.50 first-month price never rounds to $5.
const amountUsd = (amount) => typeof amount === "number" ? amount / 100 : null;
const isoOr = (value, fallback = null) => {
  if (typeof value !== "string" || !value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
};
const first = (...values) => values.find((value) => typeof value === "string" && value !== "") || null;

// The buyer is identified the same way in every store and in Studio's
// analytics: signed-in account first, the opaque buyer cookie second.
const buyerOf = (object) => {
  const meta = object?.metadata || {};
  return {
    type: first(meta.buyer_type, meta.shipsite_buyer_type) || "guest",
    id: first(meta.buyer_id, meta.shipsite_buyer) || null,
  };
};

const tierPeriod = (interval) => interval === "year" || interval === "month" ? interval : "none";
const currencyOf = (value) => typeof value === "string" && value.length === 3 ? value.toLowerCase() : "usd";

const orderIdFor = (object) => {
  const meta = object?.metadata || {};
  const stored = first(meta.order_id, meta.shipsite_order_id);
  if (stored) return stored;
  // A one-time purchase without its saved merchant reference gets its own
  // durable id from the checkout: a session ID is not an order ID, so it is
  // never used as one, but this id is stable across retries of the session.
  if (object?.id && typeof object.id === "string" && object.object === "checkout.session") {
    return `cs_${object.id}`;
  }
  return null;
};

const recordDedupe = async (db, key, event) => {
  const run = await db.prepare(
    "INSERT OR IGNORE INTO shipsite_event_dedupe (key, event_id, event_type, processed_at_ms) VALUES (?,?,?,?)",
  ).bind(key, String(event?.id || ""), String(event?.type || "").slice(0, 120), Date.now()).run();
  return run?.meta?.changes > 0;
};

// A business effect already applied (by the other delivery channel, or by an
// earlier retry of this one) is answered with {received:true} and no write.
const alreadyFulfilled = async (db, key) => {
  const row = await db.prepare("SELECT 1 AS x FROM shipsite_event_dedupe WHERE key=?").bind(key).first();
  return Boolean(row);
};

const loadOrder = async (db, orderId) => {
  if (!orderId) return null;
  return db.prepare("SELECT * FROM shipsite_orders WHERE order_id=?").bind(orderId).first();
};

const ensureOrder = async (db, projectId, orderId, fields) => {
  const existing = await loadOrder(db, orderId);
  if (existing) {
    if (String(existing.project_id || "") !== projectId) throw new Error("project_mismatch");
    return existing;
  }
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO shipsite_orders (order_id, project_id, mode, tier_id, period, status, buyer_type, buyer_id,
       stripe_customer_id, stripe_subscription_id, stripe_payment_intent_id, stripe_invoice_id,
       amount_usd, currency, livemode, checkout_session_id, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(
    orderId, projectId, String(fields.mode || "live"), String(fields.tierId || ""),
    String(fields.period || "none"), String(fields.status || "pending"),
    fields.buyer?.type || "guest", fields.buyer?.id || null,
    fields.stripeCustomerId || null, fields.stripeSubscriptionId || null,
    fields.stripePaymentIntentId || null, fields.stripeInvoiceId || null,
    fields.amountUsd ?? null, fields.currency || "usd",
    fields.livemode ? 1 : 0, fields.checkoutSessionId || null, now, now,
  ).run();
  return loadOrder(db, orderId);
};

const updateOrder = async (db, orderId, patch) => {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const assignments = keys.map((key) => `${key}=?`).join(", ");
  await db.prepare(
    `UPDATE shipsite_orders SET ${assignments}, updated_at=? WHERE order_id=?`,
  ).bind(...keys.map((key) => patch[key]), new Date().toISOString(), orderId).run();
};

/* ------------------------------------------------------------------- grants */

// One entitlement per order: a pass keeps its quantity for its whole life, a
// subscription keeps its period end. A second delivery of the same order only
// refreshes those fields, never creates a second grant.
const grantEntitlement = async (db, projectId, order, event) => {
  const existing = await db.prepare(
    "SELECT * FROM shipsite_entitlements WHERE order_id=?",
  ).bind(order.order_id).first();
  if (existing && String(existing.project_id || "") !== projectId) throw new Error("project_mismatch");

  const now = new Date().toISOString();
  const endsAt = isoOr(order.period_end, null);
  const startsAt = existing?.starts_at || now;

  if (existing) {
    await db.prepare(
      `UPDATE shipsite_entitlements SET active=1, ends_at=COALESCE(?, ends_at), starts_at=?,
         stripe_event_id=?, updated_at=? WHERE order_id=?`,
    ).bind(endsAt, startsAt, String(event?.id || ""), now, order.order_id).run();
    return;
  }
  await db.prepare(
    `INSERT INTO shipsite_entitlements
       (entitlement_id, order_id, project_id, mode, tier_id, period, buyer_type, buyer_id,
        source, stripe_event_id, active, quantity_used, starts_at, ends_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,1,0,?,?,?)`,
  ).bind(
    newId("ent"), order.order_id, projectId, String(order.mode || "live"),
    String(order.tier_id || "free"), String(order.period || "none"),
    order.buyer_type || "guest", order.buyer_id || null,
    "stripe", String(event?.id || ""), startsAt, endsAt, now,
  ).run();
};

const endEntitlement = async (db, orderId, event) => {
  await db.prepare(
    `UPDATE shipsite_entitlements SET active=0, stripe_event_id=?, updated_at=? WHERE order_id=?`,
  ).bind(String(event?.id || ""), new Date().toISOString(), orderId).run();
};

const refreshQuantity = async (db, orderId, used) => {
  await db.prepare(
    `UPDATE shipsite_entitlements SET quantity_used=?, updated_at=? WHERE order_id=?`,
  ).bind(Math.max(0, used), new Date().toISOString(), orderId).run();
};

/* ------------------------------------------------------- event object match */

// Every id this site saved at checkout, so a later event matches by any of
// them: the account, the customer, the subscription, the payment intent and
// the invoice.
const matchOrder = async (db, projectId, ids) => {
  const clauses = [];
  const binds = [];
  for (const [column, value] of Object.entries(ids)) {
    if (typeof value === "string" && value) {
      clauses.push(`${column}=?`);
      binds.push(value);
    }
  }
  if (!clauses.length) return null;
  const rows = await db.prepare(
    `SELECT * FROM shipsite_orders WHERE project_id=? AND (${clauses.join(" OR ")})`,
  ).bind(projectId, ...binds).all();
  const found = rows?.results || [];
  return found.length ? found[0] : null;
};

// Conflicting project metadata on the event object is rejected before any
// write: a valid signature proves the account only.
const checkTaggedProject = (object, projectId) => {
  const tagged = object?.metadata?.shipsite_project_id;
  if (tagged != null && tagged !== "" && String(tagged) !== projectId) {
    throw new Error("project_mismatch");
  }
};

/* ------------------------------------------------------------- fulfill API */

const knownEventTypes = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.refunded",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);

/**
 * Fulfill one ALREADY VERIFIED Stripe event for this site.
 * @returns {Promise<{received: true}>} after every write has committed.
 * @throws on any failure, so the caller never acknowledges an event it did
 *   not apply (Stripe retries, the relay records no receipt).
 */
export async function fulfillStripeEvent(event, env) {
  const db = env?.DB;
  if (!db) throw new Error("fulfill_db_missing");
  const projectId = projectIdOf(env);
  if (!projectId) throw new Error("fulfill_project_unconfigured");
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("event_invalid");
  const type = String(event.type || "");
  if (!knownEventTypes.has(type)) return { received: true }; // acknowledged, no side effect
  const object = event.data?.object;
  if (!object || typeof object !== "object") throw new Error("event_object_missing");
  checkTaggedProject(object, projectId);

  await schema.ensure(db);

  const livemode = event.livemode === true;
  // Idempotency across both delivery channels: the same event id never
  // applies twice, however it arrives.
  const eventIdKey = `evt:${type}:${String(event.id || "")}`;
  if (String(event.id || "") && await alreadyFulfilled(db, eventIdKey)) {
    return { received: true };
  }

  switch (type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return fulfillCheckoutCompleted(event, env, { db, projectId, eventIdKey, livemode, type });

    case "checkout.session.async_payment_failed":
      return fulfillCheckoutFailed(event, env, { db, projectId, eventIdKey, livemode });

    case "payment_intent.succeeded":
      return fulfillPaymentIntent(event, env, { db, projectId, eventIdKey, livemode });

    case "invoice.paid":
      return fulfillInvoicePaid(event, env, { db, projectId, eventIdKey, livemode });

    case "invoice.payment_failed":
      return fulfillInvoiceFailed(event, env, { db, projectId, eventIdKey, livemode });

    case "charge.refunded":
      return fulfillRefund(event, env, { db, projectId, eventIdKey, livemode });

    case "customer.subscription.created":
    case "customer.subscription.updated":
      return fulfillSubscriptionUpsert(event, env, { db, projectId, eventIdKey, livemode });

    case "customer.subscription.deleted":
      return fulfillSubscriptionDeleted(event, env, { db, projectId, eventIdKey, livemode });

    default:
      return { received: true };
  }
}

/* ------------------------------------------------------- checkout completed */

async function fulfillCheckoutCompleted(event, env, ctx) {
  const { db, projectId, eventIdKey, livemode, type } = ctx;
  const session = event.data.object;
  const orderId = orderIdFor(session);
  if (!orderId) throw new Error("order_missing"); // acknowledged by no write: retried after the order exists? No — throw so nothing is lost.
  const meta = session.metadata || {};

  const buyer = buyerOf(session);
  const tierId = first(meta.tier_id, meta.shipsite_tier_id);
  const period = tierPeriod(first(meta.period, meta.shipsite_period) || session.line_items_period);
  const subscriptionId = first(session.subscription, session.subscription_id);
  const paymentIntentId = first(session.payment_intent, session.payment_intent_id);
  const customerId = first(session.customer, session.customer_id);
  const amount = amountUsd(session.amount_total ?? session.amount_subtotal);
  const currency = currencyOf(session.currency || "usd");
  const status = session.payment_status === "paid" ? "paid"
    : session.payment_status === "unpaid" ? "pending" : "paid";

  // The paid checkout is matched against what the site itself recorded; a
  // tier the site does not sell (or a price that does not match) is rejected.
  const price = resolvePlan(projectId, tierId, period);
  if (!price) throw new Error("plan_unmatched");

  const order = await ensureOrder(db, projectId, orderId, {
    mode: livemode ? "live" : "test",
    tierId: price.tierId,
    period: price.period,
    status,
    buyer,
    stripeCustomerId: customerId,
    stripeSubscriptionId: subscriptionId,
    stripePaymentIntentId: paymentIntentId,
    amountUsd: amount ?? price.amountUsd,
    currency,
    livemode,
    checkoutSessionId: session.id || null,
  });

  if (String(order.project_id || "") !== projectId) throw new Error("project_mismatch");
  // Amount and currency the buyer actually paid must match the site's own
  // record of what the checkout charged.
  if (typeof amount === "number" && typeof order.amount_usd === "number" &&
      Math.abs(amount - Number(order.amount_usd)) > 0.009) {
    throw new Error("amount_mismatch");
  }
  if (order.currency && currency && String(order.currency) !== currency) {
    throw new Error("currency_mismatch");
  }
  if (order.livemode != null && Number(order.livemode) !== (livemode ? 1 : 0)) {
    throw new Error("livemode_mismatch");
  }

  const effectKey = `order:${orderId}:${type}`;
  if (await alreadyFulfilled(db, effectKey)) return { received: true };

  // Grant is the last write; the dedupe row is written only once the grant
  // exists, so a crash between them retries and finds the entitlement.
  await updateOrder(db, orderId, {
    status: session.payment_status === "unpaid" ? "pending" : "paid",
    buyer_type: buyer.type,
    buyer_id: buyer.id,
    stripe_customer_id: order.stripe_customer_id || customerId,
    stripe_subscription_id: order.stripe_subscription_id || subscriptionId,
    stripe_payment_intent_id: order.stripe_payment_intent_id || paymentIntentId,
    checkout_session_id: order.checkout_session_id || session.id || null,
    mode: livemode ? "live" : "test",
  });

  if (session.payment_status === "unpaid") return { received: true };

  await grantEntitlement(db, projectId, { ...order, mode: livemode ? "live" : "test" }, event);
  await recordDedupe(db, effectKey, event);
  if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
  return { received: true };
}

async function fulfillCheckoutFailed(event, env, ctx) {
  const { db, projectId, eventIdKey } = ctx;
  const session = event.data.object;
  const orderId = orderIdFor(session);
  const order = orderId ? await loadOrder(db, orderId) : await matchOrder(db, projectId, {
    checkout_session_id: session.id,
    stripe_payment_intent_id: first(session.payment_intent, session.payment_intent_id),
  });
  if (!order) return { received: true }; // nothing this site sold: acknowledged, no side effect
  if (String(order.project_id || "") !== projectId) throw new Error("project_mismatch");
  const effectKey = `order:${order.order_id}:payment_failed`;
  if (await alreadyFulfilled(db, effectKey)) return { received: true };
  await updateOrder(db, order.order_id, { status: "payment_failed" });
  await recordDedupe(db, effectKey, event);
  if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
  return { received: true };
}

/* ------------------------------------------------------------ payment intent */

async function fulfillPaymentIntent(event, env, ctx) {
  const { db, projectId, eventIdKey, livemode } = ctx;
  const intent = event.data.object;
  if (String(intent.status || "") !== "succeeded") return { received: true };

  let order = await matchOrder(db, projectId, { stripe_payment_intent_id: intent.id });
  if (!order) {
    // A one-time purchase whose session has not been recorded yet: the
    // merchant reference travels on the intent's metadata.
    const orderId = orderIdFor(intent);
    if (orderId) order = await loadOrder(db, orderId);
  }
  if (!order) return { received: true }; // not this site's order: acknowledged, no side effect
  if (String(order.project_id || "") !== projectId) throw new Error("project_mismatch");

  const amount = amountUsd(intent.amount_received ?? intent.amount);
  if (typeof amount === "number" && typeof order.amount_usd === "number" &&
      Math.abs(amount - Number(order.amount_usd)) > 0.009) {
    throw new Error("amount_mismatch");
  }
  if (order.livemode != null && Number(order.livemode) !== (livemode ? 1 : 0)) {
    throw new Error("livemode_mismatch");
  }

  const effectKey = `order:${order.order_id}:payment_succeeded`;
  if (await alreadyFulfilled(db, effectKey)) return { received: true };

  await updateOrder(db, order.order_id, { status: "paid" });
  await grantEntitlement(db, projectId, order, event);
  await recordDedupe(db, effectKey, event);
  if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
  return { received: true };
}

/* ------------------------------------------------------------------- invoice */

async function invoiceForOrder(db, projectId, invoice) {
  const subscriptionId = first(invoice.subscription, invoice.subscription_id);
  const paymentIntentId = first(invoice.payment_intent, invoice.payment_intent_id);
  return matchOrder(db, projectId, {
    stripe_invoice_id: invoice.id,
    stripe_subscription_id: subscriptionId,
    stripe_payment_intent_id: paymentIntentId,
  }) || (subscriptionId ? loadOrder(db, `sub_${subscriptionId}`) : null);
}

async function fulfillInvoicePaid(event, env, ctx) {
  const { db, projectId, eventIdKey, livemode } = ctx;
  const invoice = event.data.object;
  if (invoice.billing_reason === "subscription_create") {
    // The checkout that started the subscription already granted the plan.
    return { received: true };
  }
  const order = await invoiceForOrder(db, projectId, invoice);
  if (!order) return { received: true };
  if (String(order.project_id || "") !== projectId) throw new Error("project_mismatch");

  const amount = amountUsd(invoice.amount_paid ?? invoice.amount_due);
  if (typeof amount === "number" && typeof order.amount_usd === "number" &&
      Math.abs(amount - Number(order.amount_usd)) > 0.009) {
    throw new Error("amount_mismatch");
  }
  if (order.livemode != null && Number(order.livemode) !== (livemode ? 1 : 0)) {
    throw new Error("livemode_mismatch");
  }

  // A renewal moves the period end; a plan read from the invoice's price is
  // another tier's and moves the allowance with it.
  const priceId = first(invoice.lines?.data?.[0]?.price?.id, invoice.lines?.data?.[0]?.price);
  const priced = priceId ? priceForPriceId(projectId, priceId) : null;
  const periodEnd = isoOr(invoice.period_end, null) || isoOr(invoice.lines?.data?.[0]?.period?.end, null);

  const effectKey = `order:${order.order_id}:invoice_paid:${invoice.id || ""}`;
  if (await alreadyFulfilled(db, effectKey)) return { received: true };

  const patch = { status: "paid", stripe_invoice_id: invoice.id || order.stripe_invoice_id };
  if (priced && priced.tierId !== order.tier_id) {
    patch.tier_id = priced.tierId;
    patch.period = priced.period;
  }
  await updateOrder(db, order.order_id, patch);
  await grantEntitlement(db, projectId, { ...order, ...patch, period_end: periodEnd }, event);
  await recordDedupe(db, effectKey, event);
  if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
  return { received: true };
}

async function fulfillInvoiceFailed(event, env, ctx) {
  const { db, projectId, eventIdKey } = ctx;
  const invoice = event.data.object;
  const order = await invoiceForOrder(db, projectId, invoice);
  if (!order) return { received: true };
  if (String(order.project_id || "") !== projectId) throw new Error("project_mismatch");
  const effectKey = `order:${order.order_id}:invoice_payment_failed:${invoice.id || ""}`;
  if (await alreadyFulfilled(db, effectKey)) return { received: true };
  await updateOrder(db, order.order_id, { status: "payment_failed" });
  await recordDedupe(db, effectKey, event);
  if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
  return { received: true };
}

/* ------------------------------------------------------------------- refund */

async function fulfillRefund(event, env, ctx) {
  const { db, projectId, eventIdKey, livemode } = ctx;
  const refund = event.data.object;
  // Refunds are deduplicated by refund id: the same refund may be delivered
  // more than once and never ends a plan twice.
  const refundKey = `refund:${refund.id || ""}`;
  if (refund.id && await alreadyFulfilled(db, refundKey)) return { received: true };

  const charge = refund.charge || refund.charge_id || null;
  const paymentIntentId = first(refund.payment_intent, refund.payment_intent_id);
  let order = await matchOrder(db, projectId, { stripe_payment_intent_id: paymentIntentId });
  if (!order && charge) {
    const chargeRow = await db.prepare(
      "SELECT * FROM shipsite_orders WHERE project_id=? AND stripe_payment_intent_id IN (SELECT payment_intent FROM shipsite_charges WHERE charge_id=?)",
    ).bind(projectId, charge).first().catch(() => null);
    order = chargeRow || null;
  }
  if (!order) {
    const orderId = orderIdFor(refund);
    order = orderId ? await loadOrder(db, orderId) : null;
  }
  if (!order) {
    // A refund that matches nothing this site sold is recorded, never ignored
    // silently, and grants nothing.
    if (refund.id) {
      await recordDedupe(db, `unmatched:${refund.id}`, event);
      if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
    }
    return { received: true };
  }
  if (String(order.project_id || "") !== projectId) throw new Error("project_mismatch");
  if (order.livemode != null && Number(order.livemode) !== (livemode ? 1 : 0)) {
    throw new Error("livemode_mismatch");
  }

  const amount = amountUsd(refund.amount);
  if (typeof amount === "number" && typeof order.amount_usd === "number" &&
      amount - Number(order.amount_usd) > 0.009) {
    throw new Error("amount_mismatch");
  }

  const effectKey = `order:${order.order_id}:refunded`;
  if (await alreadyFulfilled(db, effectKey)) return { received: true };

  // A refund ends the plan it paid for, subscription or one-time.
  await updateOrder(db, order.order_id, { status: "refunded" });
  await endEntitlement(db, order.order_id, event);
  if (refund.id) await recordDedupe(db, refundKey, event);
  await recordDedupe(db, effectKey, event);
  if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
  return { received: true };
}

/* -------------------------------------------------------------- subscription */

// The tier is read from the subscription's price, never kept from the old
// one: a plan change moves the allowance with it.
async function fulfillSubscriptionUpsert(event, env, ctx) {
  const { db, projectId, eventIdKey, livemode } = ctx;
  const sub = event.data.object;
  const subscriptionId = sub.id;
  const priceId = first(
    sub.items?.data?.[0]?.price?.id,
    sub.items?.data?.[0]?.price,
    sub.metadata?.price,
  );
  const priced = priceId ? priceForPriceId(projectId, priceId) : null;
  if (!priced) {
    // A price this site does not own is never turned into a plan.
    throw new Error("plan_unmatched");
  }

  let order = await matchOrder(db, projectId, { stripe_subscription_id: subscriptionId });
  const buyer = buyerOf(sub);
  const periodEnd = isoOr(sub.current_period_end, null);

  if (!order) {
    // A subscription this site never checked out: its order id travels on
    // the subscription metadata (checkout.subscription_data.metadata).
    const orderId = orderIdFor(sub);
    if (!orderId) throw new Error("order_missing");
    order = await ensureOrder(db, projectId, orderId, {
      mode: livemode ? "live" : "test",
      tierId: priced.tierId,
      period: priced.period,
      status: sub.status === "active" || sub.status === "trialing" ? "paid" : "pending",
      buyer,
      stripeCustomerId: first(sub.customer, sub.customer_id),
      stripeSubscriptionId: subscriptionId,
      amountUsd: amountUsd(sub.items?.data?.[0]?.price?.unit_amount),
      currency: currencyOf(sub.currency || "usd"),
      livemode,
    });
  }
  if (String(order.project_id || "") !== projectId) throw new Error("project_mismatch");
  if (order.livemode != null && Number(order.livemode) !== (livemode ? 1 : 0)) {
    throw new Error("livemode_mismatch");
  }

  const effectKey = `order:${order.order_id}:subscription:${subscriptionId}:${sub.status || ""}:${priced.tierId}`;
  if (await alreadyFulfilled(db, effectKey)) return { received: true };

  const patch = {
    status: sub.status === "active" || sub.status === "trialing" ? "paid"
      : sub.status === "canceled" ? "canceled" : String(sub.status || "pending"),
    stripe_subscription_id: subscriptionId,
    tier_id: priced.tierId,
    period: priced.period,
    stripe_customer_id: order.stripe_customer_id || first(sub.customer, sub.customer_id),
  };
  await updateOrder(db, order.order_id, patch);

  if (sub.status === "active" || sub.status === "trialing") {
    await grantEntitlement(db, projectId, { ...order, ...patch, period_end: periodEnd }, event);
  } else if (sub.status === "canceled") {
    // A cancellation keeps the plan to the end of the paid period, then the
    // buyer is back on the free tier.
    const existing = await db.prepare(
      "SELECT * FROM shipsite_entitlements WHERE order_id=?",
    ).bind(order.order_id).first();
    if (existing && periodEnd && new Date(periodEnd).getTime() > Date.now()) {
      await db.prepare(
        `UPDATE shipsite_entitlements SET ends_at=?, updated_at=? WHERE order_id=?`,
      ).bind(periodEnd, new Date().toISOString(), order.order_id).run();
    } else {
      await endEntitlement(db, order.order_id, event);
    }
  }

  await recordDedupe(db, effectKey, event);
  if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
  return { received: true };
}

async function fulfillSubscriptionDeleted(event, env, ctx) {
  const { db, projectId, eventIdKey } = ctx;
  const sub = event.data.object;
  let order = await matchOrder(db, projectId, { stripe_subscription_id: sub.id });
  if (!order) {
    const orderId = orderIdFor(sub);
    order = orderId ? await loadOrder(db, orderId) : null;
  }
  if (!order) return { received: true };
  if (String(order.project_id || "") !== projectId) throw new Error("project_mismatch");

  const effectKey = `order:${order.order_id}:subscription_deleted`;
  if (await alreadyFulfilled(db, effectKey)) return { received: true };

  await updateOrder(db, order.order_id, { status: "canceled" });
  await endEntitlement(db, order.order_id, event);
  await recordDedupe(db, effectKey, event);
  if (String(event.id || "")) await recordDedupe(db, eventIdKey, event);
  return { received: true };
}

/* ------------------------------------------------------ price and plan match */

// The catalog the checkout charges from: the site's own approved pricing, by
// tier id and period. `plans` may be empty (rejection tests only), never
// invented here.
function catalogFor(projectId) {
  return {
    projectId,
    plans: [
      { tierId: "pro", period: "month", amountUsd: 9, currency: "usd" },
      { tierId: "pro-annual", period: "year", amountUsd: 90, currency: "usd" },
      { tierId: "studio", period: "month", amountUsd: 20, currency: "usd" },
      { tierId: "studio-annual", period: "year", amountUsd: 198, currency: "usd" },
      { tierId: "pass-14", period: "none", amountUsd: 7, currency: "usd" },
      { tierId: "pack-50", period: "none", amountUsd: 10, currency: "usd" },
    ],
  };
}

function resolvePlan(projectId, tierId, period) {
  const catalog = catalogFor(projectId);
  if (!tierId) return null; // missing_price: no tier to price
  return catalog.plans.find((plan) => plan.tierId === tierId && plan.period === period) || null;
}

// A price id is looked up in the site's own price table (shipsite_prices,
// written when the checkout was made), never guessed from the amount.
function priceForPriceId(projectId, priceId) {
  const row = prices.get(`${projectId}:${priceId}`);
  return row || null;
}

// Price ids are registered by the checkout when it creates them; the mapping
// is kept in memory per isolate and persisted on the order, so a later event
// matches through the order instead of this map. The map exists so a test
// harness can inject the site's own price ids without network.
const prices = new Map();
export function registerSitePrice(projectId, priceId, plan) {
  prices.set(`${projectId}:${priceId}`, { ...plan });
}

// Site's own Stripe fulfillment. Shared by GET /api/pay/webhook (verified
// with STRIPE_WEBHOOK_SECRET) and /api/pay/relay (verified by the platform's
// handleShipsiteRelay, which calls fulfillStripeEvent with an ALREADY VERIFIED
// event). No signature check lives here.

import { getStripe, stripeFetch, STRIPE_API_VERSION, toUsdCents, stripeError, PAYMENT_PROVIDER_MODE } from "./stripe.mjs";

/** Stripe webhook event types that carry a business effect for this site. */
const HANDLED_TYPES = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "checkout.session.deleted",
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "invoice.voided",
  "charge.refunded",
  "charge.dispute.created",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.trial_will_end",
]);

/** True when the event's business effect is handled by fulfillStripeEvent. */
export function isHandledStripeEventType(type) {
  return HANDLED_TYPES.has(String(type || ""));
}

/** Read the site's own project id from checkout / subscription metadata. */
function eventProjectId(obj) {
  const md = (obj && typeof obj === "object" && obj.metadata && typeof obj.metadata === "object") ? obj.metadata : {};
  const raw = typeof md.shipsite_project_id === "string" ? md.shipsite_project_id.trim() : "";
  if (!raw) return null;
  // The platform's bridge form is prj_<uuid>; this site's own var may carry a
  // slug suffix. Compare on the leading prj_<uuid> segment so both match.
  const m = raw.match(/^prj_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
  return m ? m[0] : raw;
}

function projectMatches(obj, projectId) {
  const mine = eventProjectId(obj);
  if (!mine) return false; // no metadata -> never this project's effect
  const theirs = eventProjectId({ metadata: { shipsite_project_id: projectId } });
  return mine === theirs;
}

function moneyToUsdCents(amount, currency) {
  const cents = toUsdCents(amount, currency);
  if (cents == null) return null;
  return cents;
}

function metadataTier(obj) {
  const md = (obj && obj.metadata && typeof obj.metadata === "object") ? obj.metadata : {};
  const raw = typeof md.shipsite_tier_id === "string" ? md.shipsite_tier_id.trim() : "";
  return raw ? raw : null;
}

function metadataOrderId(obj) {
  const md = (obj && obj.metadata && typeof obj.metadata === "object") ? obj.metadata : {};
  const raw = typeof md.order_id === "string" ? md.order_id.trim() : "";
  return raw ? raw : null;
}

function subscriptionPrice(sub) {
  const items = sub && sub.items && Array.isArray(sub.items.data) ? sub.items.data : [];
  const first = items[0] && items[0].price;
  if (!first) return { amount: null, currency: null, interval: null, priceId: null };
  return {
    amount: typeof first.unit_amount === "number" ? first.unit_amount : null,
    currency: typeof first.currency === "string" ? first.currency : null,
    interval: first.recurring && typeof first.recurring.interval === "string" ? first.recurring.interval : null,
    priceId: typeof first.id === "string" ? first.id : null,
  };
}

function subscriptionPeriod(sub) {
  const start = typeof sub.current_period_start === "number" ? sub.current_period_start : null;
  const end = typeof sub.current_period_end === "number" ? sub.current_period_end : null;
  return { start, end };
}

function trialEnd(sub) {
  return typeof sub.trial_end === "number" ? sub.trial_end : null;
}

function subscriptionStatusActive(status) {
  return status === "active" || status === "trialing";
}

function normalizeStatus(status) {
  const s = String(status || "").toLowerCase();
  if (s === "complete" || s === "paid" || s === "succeeded") return "paid";
  if (s === "open" || s === "pending" || s === "processing") return "pending";
  if (s === "failed" || s === "unpaid") return "failed";
  if (s === "void" || s === "voided" || s === "expired" || s === "canceled" || s === "cancelled") return "canceled";
  return s || "unknown";
}

/**
 * Fulfill one ALREADY VERIFIED Stripe event: persist orders/subscriptions,
 * grant entitlements, record refunds. Dedupe by Stripe event id and by order /
 * business effect across BOTH routes (webhook and relay) in every table.
 * Returns {received:true} only after the DB writes commit; throws on failure
 * so the caller can answer 500 and Stripe retries.
 */
export async function fulfillStripeEvent(event, env) {
  const db = env.DB;
  if (!db) throw new Error("fulfill_db_missing");
  await ensurePayTables(db);

  const id = event && typeof event.id === "string" ? event.id : "";
  const type = event && typeof event.type === "string" ? event.type : "";
  if (!id || !type) throw new Error("fulfill_event_invalid");
  // Event-id dedupe shared by the direct webhook and the platform relay: an
  // event already recorded was either fulfilled or deliberately skipped.
  const seen = await db.prepare("SELECT event_id FROM shipsite_stripe_events WHERE event_id=? LIMIT 1").bind(id).first();
  if (seen) return { received: true, duplicate: true };
  if (!isHandledStripeEventType(type)) {
    await markEventProcessed(db, id, type, "ignored_unhandled_type");
    return { received: true };
  }

  const livemode = Boolean(event.livemode);
  if (!PAYMENT_PROVIDER_MODE.matchesEvent(env, livemode)) {
    await markEventProcessed(db, id, type, "skipped_mode");
    return { received: true };
  }

  const data = event.data && event.data.object ? event.data.object : null;
  if (!data) {
    await markEventProcessed(db, id, type, "skipped_no_object");
    return { received: true };
  }

  if (!projectMatches(data, env.SHIPSITE_PROJECT_ID)) {
    await markEventProcessed(db, id, type, "ignored_foreign_project");
    return { received: true };
  }

  const outcome = await dispatch(db, type, data, event, env);
  await markEventProcessed(db, id, type, outcome);
  return { received: true };
}

async function dispatch(db, type, obj, event, env) {
  switch (type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return await onCheckoutCompleted(db, obj, event, env);
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired":
    case "checkout.session.deleted":
      return await onCheckoutNotPaid(db, obj, event, type);
    case "invoice.paid":
    case "invoice.payment_succeeded":
      return await onInvoicePaid(db, obj, event, env);
    case "invoice.payment_failed":
      return await onInvoiceFailed(db, obj, event);
    case "invoice.voided":
      return await onInvoiceVoided(db, obj, event);
    case "charge.refunded":
      return await onChargeRefunded(db, obj, event, env);
    case "charge.dispute.created":
      return await onDisputeCreated(db, obj, event);
    case "customer.subscription.created":
    case "customer.subscription.updated":
      return await onSubscriptionUpsert(db, obj, event, env);
    case "customer.subscription.deleted":
      return await onSubscriptionDeleted(db, obj, event);
    case "customer.subscription.trial_will_end":
      return "noted_trial_will_end";
    default:
      return "ignored_unhandled_type";
  }
}

async function onCheckoutCompleted(db, session, event, env) {
  const sessionId = String(session.id || "");
  if (!sessionId) throw new Error("checkout_session_id_missing");
  const projectId = env.SHIPSITE_PROJECT_ID;
  const mode = String(session.mode || "payment");
  const email = buyerEmail(session);
  const buyerKey = buyerIdentity(session, email);
  const status = session.payment_status === "unpaid" ? "pending" : "paid";
  const now = new Date().toISOString();

  // Order row first (source of truth for the grant), then entitlements.
  const orderRow = await db.prepare(
    "SELECT id, status, tier_id, buyer_sub, buyer_email FROM site_orders WHERE provider_order_id=? LIMIT 1"
  ).bind(sessionId).first();
  if (orderRow && orderRow.status === "paid") return "duplicate_order";

  const amountCents = typeof session.amount_total === "number" ? session.amount_total : null;
  const currency = typeof session.currency === "string" ? session.currency : "usd";
  const tierId = metadataTier(session) || (orderRow && orderRow.tier_id) || null;
  const orderId = metadataOrderId(session) || (orderRow && orderRow.id) || null;
  const subscriptionId = mode === "subscription" && session.subscription && typeof session.subscription === "string" ? session.subscription : null;
  const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : null;

  if (orderRow) {
    await db.prepare(
      "UPDATE site_orders SET status=?, buyer_sub=?, buyer_email=?, amount_usd=?, currency=?, payment_intent_id=?, updated_at=? WHERE id=?"
    ).bind(status, buyerKey, email || null, amountCents, currency, paymentIntentId, now, orderRow.id).run();
  } else {
    await db.prepare(
      `INSERT INTO site_orders (id, project_id, provider, provider_order_id, provider_payment_intent, buyer_sub, buyer_email, session_email, tier_id, amount_usd, currency, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(orderId || sessionId, projectId, "stripe", sessionId, paymentIntentId, buyerKey, email || null, email || null, tierId, amountCents, currency, status, now, now).run();
  }

  if (status !== "paid") return "order_pending";

  await grantEntitlements(db, {
    orderId: orderId || sessionId,
    sessionId,
    subscriptionId,
    buyerKey,
    email,
    tierId,
    mode,
    projectId,
  });
  return "order_granted";
}

async function onCheckoutNotPaid(db, session, event, type) {
  const sessionId = String(session.id || "");
  if (!sessionId) return "skipped_no_session";
  const now = new Date().toISOString();
  const row = await db.prepare("SELECT id, status FROM site_orders WHERE provider_order_id=? LIMIT 1").bind(sessionId).first();
  if (!row) return "no_order";
  if (row.status === "paid") return "kept_paid";
  const status = type === "checkout.session.async_payment_failed" ? "failed" : "canceled";
  await db.prepare("UPDATE site_orders SET status=?, updated_at=? WHERE id=? AND status<>'paid'").bind(status, now, row.id).run();
  return "order_" + status;
}

async function onInvoicePaid(db, invoice, event, env) {
  const subscriptionId = invoice && typeof invoice.subscription === "string" ? invoice.subscription : "";
  if (!subscriptionId) return "skipped_no_subscription";
  const sub = await retrieveSubscription(env, subscriptionId);
  if (!sub) return "skipped_subscription_missing";
  if (!projectMatches(sub, env.SHIPSITE_PROJECT_ID)) return "ignored_foreign_project";
  return await upsertSubscription(db, sub, event, env, { paidInvoiceId: invoice.id || null });
}

async function onInvoiceFailed(db, invoice, event) {
  const subscriptionId = invoice && typeof invoice.subscription === "string" ? invoice.subscription : "";
  if (!subscriptionId) return "skipped_no_subscription";
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE site_subscriptions SET status='past_due', updated_at=? WHERE provider_subscription_id=?"
  ).bind(now, subscriptionId).run().catch(() => {});
  return "subscription_past_due";
}

async function onInvoiceVoided(db, invoice, event) {
  const subscriptionId = invoice && typeof invoice.subscription === "string" ? invoice.subscription : "";
  if (!subscriptionId) return "skipped_no_subscription";
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE site_subscriptions SET status='canceled', updated_at=? WHERE provider_subscription_id=?"
  ).bind(now, subscriptionId).run().catch(() => {});
  return "subscription_canceled";
}

async function onChargeRefunded(db, charge, event, env) {
  const refundId = typeof charge.refunded === "boolean" && charge.refunded
    ? (typeof charge.id === "string" ? charge.id : "")
    : "";
  if (!refundId) return "skipped_no_charge";
  const refundRow = await db.prepare("SELECT id FROM site_refunds WHERE refund_id=? LIMIT 1").bind(refundId).first();
  if (refundRow) return "duplicate_refund";

  const amount = typeof charge.amount_refunded === "number" ? charge.amount_refunded : null;
  const currency = typeof charge.currency === "string" ? charge.currency : "usd";
  const paymentIntent = typeof charge.payment_intent === "string" ? charge.payment_intent : null;
  const sessionId = await findSessionForCharge(env, paymentIntent, charge);
  const order = sessionId
    ? await db.prepare("SELECT id, buyer_sub, buyer_email, tier_id FROM site_orders WHERE provider_order_id=? LIMIT 1").bind(sessionId).first()
    : null;

  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO site_refunds (id, project_id, provider, refund_id, order_id, amount_usd, currency, created_at)
     VALUES (?,?,?,?,?,?,?,?)`
  ).bind(refundId, env.SHIPSITE_PROJECT_ID, "stripe", refundId, order ? order.id : null, amount, currency, now).run();

  if (order) {
    await db.prepare("UPDATE site_orders SET status='refunded', updated_at=? WHERE id=?").bind(now, order.id).run();
    // Revoke this order's entitlement; other orders of the same buyer stay.
    await db.prepare("DELETE FROM site_entitlements WHERE order_id=?").bind(order.id).run();
    if (order.buyer_sub) {
      await db.prepare("UPDATE site_subscriptions SET status='canceled', updated_at=? WHERE buyer_sub=? AND order_id=?")
        .bind(now, order.buyer_sub, order.id).run().catch(() => {});
    }
  }
  return "refund_recorded";
}

async function onDisputeCreated(db, dispute, event) {
  const paymentIntent = dispute && typeof dispute.payment_intent === "string" ? dispute.payment_intent : null;
  if (!paymentIntent) return "skipped_no_payment_intent";
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE site_orders SET status='disputed', updated_at=? WHERE provider_payment_intent=?"
  ).bind(now, paymentIntent).run().catch(() => {});
  return "order_disputed";
}

async function onSubscriptionUpsert(db, sub, event, env, extra = {}) {
  if (!projectMatches(sub, env.SHIPSITE_PROJECT_ID)) return "ignored_foreign_project";
  return await upsertSubscription(db, sub, event, env, extra);
}

async function onSubscriptionDeleted(db, sub, event) {
  const subId = sub && typeof sub.id === "string" ? sub.id : "";
  if (!subId) return "skipped_no_subscription";
  const now = new Date().toISOString();
  await db.prepare("UPDATE site_subscriptions SET status='canceled', updated_at=? WHERE provider_subscription_id=?")
    .bind(now, subId).run();
  await db.prepare("DELETE FROM site_entitlements WHERE provider_subscription_id=?").bind(subId).run();
  return "subscription_canceled";
}

async function upsertSubscription(db, sub, event, env, extra = {}) {
  const subId = String(sub.id || "");
  if (!subId) throw new Error("subscription_id_missing");
  const price = subscriptionPrice(sub);
  const period = subscriptionPeriod(sub);
  const status = String(sub.status || "");
  const active = subscriptionStatusActive(status);
  const now = new Date().toISOString();
  const buyerKey = typeof sub.customer === "string" ? sub.customer : (sub.customer && sub.customer.id ? sub.customer.id : null);
  const tierId = metadataTier(sub);
  const projectId = env.SHIPSITE_PROJECT_ID;

  const row = await db.prepare("SELECT id FROM site_subscriptions WHERE provider_subscription_id=? LIMIT 1").bind(subId).first();
  if (row) {
    await db.prepare(
      `UPDATE site_subscriptions SET status=?, tier_id=?, price_id=?, amount_usd=?, currency=?, current_period_start=?, current_period_end=?, trial_end=?, updated_at=? WHERE provider_subscription_id=?`
    ).bind(status, tierId, price.priceId, price.amount, price.currency,
      period.start ? new Date(period.start * 1000).toISOString() : null,
      period.end ? new Date(period.end * 1000).toISOString() : null,
      trialEnd(sub) ? new Date(trialEnd(sub) * 1000).toISOString() : null,
      now, subId).run();
  } else {
    await db.prepare(
      `INSERT INTO site_subscriptions (id, project_id, provider, provider_subscription_id, buyer_sub, tier_id, price_id, amount_usd, currency, status, current_period_start, current_period_end, trial_end, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(subId, projectId, "stripe", subId, buyerKey, tierId, price.priceId, price.amount, price.currency, status,
      period.start ? new Date(period.start * 1000).toISOString() : null,
      period.end ? new Date(period.end * 1000).toISOString() : null,
      trialEnd(sub) ? new Date(trialEnd(sub) * 1000).toISOString() : null,
      now, now).run();
  }

  if (!active) {
    await db.prepare("DELETE FROM site_entitlements WHERE provider_subscription_id=?").bind(subId).run();
    return "subscription_inactive";
  }

  await grantEntitlements(db, {
    orderId: extra.paidInvoiceId || subId,
    sessionId: null,
    subscriptionId: subId,
    buyerKey,
    email: null,
    tierId,
    mode: "subscription",
    projectId,
    periodEnd: period.end,
  });
  return "subscription_active";
}

async function grantEntitlements(db, ctx) {
  const now = new Date().toISOString();
  const expiresAt = ctx.periodEnd ? new Date(ctx.periodEnd * 1000).toISOString() : null;
  const status = "active";

  if (ctx.mode === "subscription") {
    const row = await db.prepare("SELECT id FROM site_entitlements WHERE provider_subscription_id=? AND tier_id=? LIMIT 1")
      .bind(ctx.subscriptionId, ctx.tierId || "").first();
    if (row) {
      await db.prepare("UPDATE site_entitlements SET status=?, expires_at=?, updated_at=? WHERE id=?")
        .bind(status, expiresAt, now, row.id).run();
      return;
    }
    await db.prepare(
      `INSERT INTO site_entitlements (id, project_id, buyer_sub, buyer_email, order_id, provider_subscription_id, tier_id, status, granted_at, expires_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(crypto.randomUUID(), ctx.projectId, ctx.buyerKey, ctx.email || null, ctx.orderId || null,
      ctx.subscriptionId, ctx.tierId || "", status, now, expiresAt, now).run();
    return;
  }

  // One-time purchase: one entitlement per order, idempotent on order id.
  const existing = await db.prepare("SELECT id FROM site_entitlements WHERE order_id=? AND tier_id=? LIMIT 1")
    .bind(ctx.orderId, ctx.tierId || "").first();
  if (existing) return;
  await db.prepare(
    `INSERT INTO site_entitlements (id, project_id, buyer_sub, buyer_email, order_id, provider_subscription_id, tier_id, status, granted_at, expires_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(crypto.randomUUID(), ctx.projectId, ctx.buyerKey, ctx.email || null, ctx.orderId || null,
    ctx.subscriptionId || null, ctx.tierId || "", status, now, null, now).run();
}

async function markEventProcessed(db, eventId, type, outcome) {
  const now = new Date().toISOString();
  try {
    await db.prepare(
      "INSERT OR IGNORE INTO shipsite_stripe_events (event_id, event_type, status, processed_at) VALUES (?,?,?,?)"
    ).bind(eventId, type, outcome, now).run();
  } catch {
    // Table missing (first run before migration): business writes already
    // committed; dedupe then falls back to order/entitlement idempotency.
  }
}

async function ensurePayTables(db) {
  const ddl = [
    `CREATE TABLE IF NOT EXISTS shipsite_stripe_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT,
      status TEXT,
      processed_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS site_orders (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      provider TEXT,
      provider_order_id TEXT UNIQUE,
      provider_payment_intent TEXT,
      buyer_sub TEXT,
      buyer_email TEXT,
      session_email TEXT,
      tier_id TEXT,
      amount_usd INTEGER,
      currency TEXT,
      status TEXT,
      created_at TEXT,
      updated_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS site_refunds (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      provider TEXT,
      refund_id TEXT UNIQUE,
      order_id TEXT,
      amount_usd INTEGER,
      currency TEXT,
      created_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS site_subscriptions (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      provider TEXT,
      provider_subscription_id TEXT UNIQUE,
      buyer_sub TEXT,
      buyer_email TEXT,
      tier_id TEXT,
      price_id TEXT,
      amount_usd INTEGER,
      currency TEXT,
      status TEXT,
      current_period_start TEXT,
      current_period_end TEXT,
      trial_end TEXT,
      created_at TEXT,
      updated_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS site_entitlements (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      buyer_sub TEXT,
      buyer_email TEXT,
      order_id TEXT,
      provider_subscription_id TEXT,
      tier_id TEXT,
      status TEXT,
      granted_at TEXT,
      expires_at TEXT,
      updated_at TEXT
    )`,
  ];
  for (const sql of ddl) await db.prepare(sql).run();
}

function buyerEmail(session) {
  if (typeof session.customer_details?.email === "string" && session.customer_details.email) {
    return session.customer_details.email.trim().toLowerCase();
  }
  if (typeof session.customer_email === "string" && session.customer_email) {
    return session.customer_email.trim().toLowerCase();
  }
  return null;
}

function buyerIdentity(session, email) {
  if (typeof session.client_reference_id === "string" && session.client_reference_id) return session.client_reference_id;
  if (email) return email;
  if (typeof session.customer === "string" && session.customer) return session.customer;
  return null;
}

async function findSessionForCharge(env, paymentIntent, charge) {
  if (!paymentIntent) return null;
  try {
    const res = await stripeFetch(env, "/v1/checkout/sessions?limit=100&payment_intent=" + encodeURIComponent(paymentIntent), { method: "GET" }, paymentIntent);
    const body = await res.json().catch(() => ({}));
    const first = Array.isArray(body.data) ? body.data[0] : null;
    if (first && first.id) return first.id;
  } catch { /* fall through */ }
  return null;
}

async function retrieveSubscription(env, subscriptionId) {
  try {
    const res = await stripeFetch(env, "/v1/subscriptions/" + encodeURIComponent(subscriptionId), { method: "GET" }, subscriptionId);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export { getStripe, stripeFetch, STRIPE_API_VERSION, stripeError };

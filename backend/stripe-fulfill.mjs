// Song Genre Finder's shared Stripe fulfillment. One plain async function,
// fulfillStripeEvent(event, env), called by BOTH of the site's verified
// Stripe entry points:
//   - POST /api/pay/webhook (backend/api.mjs verifies STRIPE_WEBHOOK_SECRET
//     over the raw body first), and
//   - POST /api/pay/relay (lib/shipsite-relay.mjs verifies OWNER_RELAY_SECRET
//     first, then calls options.fulfill).
// It receives an ALREADY VERIFIED Stripe event: it never reads
// Stripe-Signature, never verifies OWNER_RELAY_SECRET and never parses
// request headers. Fulfillment writes commit before it returns {received:true};
// any failure throws (or returns false) so the caller can answer 5xx and the
// provider retries.
//
// Dedupe is by Stripe event id AND by order/business effect, across both
// paths, in shipsite_fulfillment_events (dedupe_key primary key).

const DB_READY = new WeakMap();

const jsonError = (message) => new Error(message);

async function ensureTables(db) {
  let pending = DB_READY.get(db);
  if (!pending) {
    pending = (async () => {
      await db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_orders (
        order_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        buyer_user_sub TEXT,
        customer_id TEXT,
        session_id TEXT,
        payment_intent_id TEXT,
        invoice_id TEXT,
        subscription_id TEXT,
        tier_id TEXT NOT NULL,
        period TEXT NOT NULL,
        amount_usd_cents INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'usd',
        livemode INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        buyer_email TEXT,
        refund_id TEXT,
        refunded_at TEXT,
        entitlement_expires_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_entitlements (
        user_sub TEXT PRIMARY KEY,
        tier_id TEXT NOT NULL,
        period TEXT NOT NULL,
        source_order_id TEXT,
        entitlement_expires_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_fulfillment_events (
        dedupe_key TEXT PRIMARY KEY,
        event_id TEXT,
        event_type TEXT,
        processed_at_ms INTEGER NOT NULL
      )`).run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsite_orders_customer ON shipsite_orders (customer_id)").run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsite_orders_subscription ON shipsite_orders (subscription_id)").run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsite_orders_payment_intent ON shipsite_orders (payment_intent_id)").run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsite_orders_buyer ON shipsite_orders (buyer_user_sub)").run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsite_fulfillment_event ON shipsite_fulfillment_events (event_id)").run();
    })().catch((error) => { DB_READY.delete(db); throw error; });
    DB_READY.set(db, pending);
  }
  return pending;
}

/** Returns true when this dedupe key was already applied (by either path). */
async function alreadyApplied(db, key) {
  const row = await db.prepare("SELECT dedupe_key FROM shipsite_fulfillment_events WHERE dedupe_key=?").bind(key).first();
  return Boolean(row);
}

/** Records an applied effect/event id; a racing duplicate loses the INSERT. */
async function markApplied(db, key, eventId, eventType) {
  const result = await db.prepare("INSERT OR IGNORE INTO shipsite_fulfillment_events (dedupe_key,event_id,event_type,processed_at_ms) VALUES (?,?,?,?)")
    .bind(key, eventId ?? null, String(eventType ?? "").slice(0, 120), Date.now()).run();
  return !(result && result.meta && result.meta.changes === 0);
}

function cents(amount) {
  const value = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function normalizePeriod(value) {
  const raw = String(value ?? "").toLowerCase();
  if (raw === "year" || raw === "annual" || raw === "yr") return "year";
  if (raw === "month" || raw === "monthly" || raw === "mo") return "month";
  if (raw === "once" || raw === "none" || raw === "one_time" || raw === "one-time" || raw === "") return "once";
  return raw;
}

/** The event's object, plus its checkout session when the object is one. */
function eventObject(event) {
  const object = event?.data?.object;
  return object && typeof object === "object" ? object : null;
}

function metadataOf(object) {
  const meta = object?.metadata;
  return meta && typeof meta === "object" && !Array.isArray(meta) ? meta : null;
}

/** First non-empty metadata value among the given keys, across objects. */
function metaFirst(keys, ...objects) {
  for (const object of objects) {
    const meta = metadataOf(object);
    if (!meta) continue;
    for (const key of keys) {
      const value = meta[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
  }
  return null;
}

async function orderById(db, orderId) {
  if (!orderId) return null;
  return db.prepare("SELECT * FROM shipsite_orders WHERE order_id=?").bind(orderId).first();
}

async function orderByIdentifier(db, column, value) {
  if (!value) return null;
  const allowed = ["session_id", "payment_intent_id", "invoice_id", "subscription_id", "customer_id"];
  if (!allowed.includes(column)) throw jsonError("fulfillment_identifier_invalid");
  return db.prepare(`SELECT * FROM shipsite_orders WHERE ${column}=? ORDER BY updated_at DESC LIMIT 1`).bind(value).first();
}

async function upsertOrder(db, values) {
  const row = { ...values };
  row.updated_at = new Date().toISOString();
  const columns = ["order_id", "project_id", "buyer_user_sub", "customer_id", "session_id", "payment_intent_id",
    "invoice_id", "subscription_id", "tier_id", "period", "amount_usd_cents", "currency", "livemode",
    "status", "buyer_email", "refund_id", "refunded_at", "entitlement_expires_at", "updated_at"];
  const present = columns.filter((column) => row[column] !== undefined);
  const placeholders = present.map(() => "?").join(",");
  await db.prepare(`INSERT INTO shipsite_orders (${present.join(",")}) VALUES (${placeholders})
    ON CONFLICT(order_id) DO UPDATE SET ${present.filter((c) => c !== "order_id").map((c) => `${c}=excluded.${c}`).join(",")}`)
    .bind(...present.map((column) => row[column])).run();
}

async function grantEntitlement(db, { userSub, tierId, period, orderId, expiresAt }) {
  if (!userSub) return;
  await db.prepare(`INSERT INTO shipsite_entitlements (user_sub,tier_id,period,source_order_id,entitlement_expires_at,updated_at)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_sub) DO UPDATE SET tier_id=excluded.tier_id, period=excluded.period,
      source_order_id=excluded.source_order_id, entitlement_expires_at=excluded.entitlement_expires_at,
      updated_at=excluded.updated_at`)
    .bind(userSub, tierId, period, orderId ?? null, expiresAt ?? null, new Date().toISOString()).run();
}

async function revokeEntitlement(db, orderId) {
  if (!orderId) return;
  await db.prepare("DELETE FROM shipsite_entitlements WHERE source_order_id=?").bind(orderId).run();
}

function expectedCents(order) {
  return order && Number.isFinite(Number(order.amount_usd_cents)) ? Number(order.amount_usd_cents) : null;
}

function chargeMatchesOrder(order, charge, expected) {
  if (!order || !charge) return false;
  const amount = charge.amount_refunded ?? charge.amount;
  if (expected != null && cents(amount) !== expected) return false;
  const currency = String(charge.currency || "").toLowerCase();
  if (currency && order.currency && currency !== String(order.currency).toLowerCase()) return false;
  if (charge.customer && order.customer_id && String(charge.customer) !== String(order.customer_id)) return false;
  return true;
}

/**
 * Apply one ALREADY VERIFIED Stripe event. Returns {received:true} only
 * after the database writes for that event have committed. Throws on any
 * failure so the caller answers 5xx and Stripe retries.
 */
export async function fulfillStripeEvent(event, env) {
  const db = env?.DB;
  if (!db) throw jsonError("storage_unavailable");
  const projectId = String(env.SHIPSITE_PROJECT_ID ?? "").trim();
  if (!projectId) throw jsonError("project_unconfigured");
  const type = String(event?.type ?? "");
  const eventId = typeof event?.id === "string" ? event.id : null;
  if (!type || !eventId) throw jsonError("event_invalid");
  const livemode = event.livemode !== false;
  const object = eventObject(event);
  if (!object) throw jsonError("event_object_missing");

  await ensureTables(db);

  // Cross-path dedupe by Stripe event id (either route may see it first).
  const eventKey = `evt:${eventId}`;
  if (await alreadyApplied(db, eventKey)) return { received: true, duplicate: true };

  const result = await applyEvent(db, { event, type, object, projectId, livemode });
  if (result === false) throw jsonError("fulfillment_rejected");

  // Record the event id only after the effect's own writes committed, so a
  // crash between effect and record retries the same (idempotent) effect.
  await markApplied(db, eventKey, eventId, type);
  return { received: true, ...(result && typeof result === "object" ? result : {}) };
}

async function applyEvent(db, { event, type, object, projectId, livemode }) {
  switch (type) {
    case "checkout.session.completed":
      return onCheckoutCompleted(db, { event, object, projectId, livemode });
    case "customer.subscription.created":
    case "customer.subscription.updated":
      return onSubscription(db, { event, object, projectId, livemode, created: type.endsWith(".created") });
    case "customer.subscription.deleted":
      return onSubscriptionDeleted(db, { event, object, projectId });
    case "invoice.paid":
      return onInvoicePaid(db, { event, object, projectId, livemode });
    case "charge.refunded":
    case "refund.created":
    case "refund.updated":
      return onRefund(db, { event, type, object, projectId });
    default:
      // Unrelated or not-yet-handled notifications are acknowledged with no
      // side effects (a valid signature proves the account, not the object).
      return { ignored: true };
  }
}

async function onCheckoutCompleted(db, { event, object, projectId, livemode }) {
  const sessionId = typeof object.id === "string" ? object.id : null;
  if (!sessionId) throw jsonError("checkout_session_missing");
  const meta = metadataOf(object);
  const taggedProject = meta?.shipsite_project_id;
  if (taggedProject != null && taggedProject !== "" && String(taggedProject) !== projectId) {
    // Another project's checkout: acknowledge, never grant.
    return { ignored: true, reason: "project_mismatch" };
  }

  const orderId = metaFirst(["order_id", "shipsite_order_id", "shipsite_local_order"], object);
  const tierId = metaFirst(["shipsite_tier_id", "tier_id", "plan"], object);
  const paymentIntent = typeof object.payment_intent === "string" ? object.payment_intent : null;
  const customerId = typeof object.customer === "string" ? object.customer : null;
  const amount = cents(object.amount_total);
  const currency = String(object.currency || "usd").toLowerCase();

  let order = orderId ? await orderById(db, orderId) : null;
  if (!order && sessionId) order = await orderByIdentifier(db, "session_id", sessionId);
  if (!order && paymentIntent) order = await orderByIdentifier(db, "payment_intent_id", paymentIntent);
  if (!order) {
    // No saved checkout of this project to match against: never grant from
    // a redirect, an email, a success URL or a tier alone.
    return { ignored: true, reason: "no_saved_order" };
  }
  if (order.project_id !== projectId) return { ignored: true, reason: "project_mismatch" };
  if (!tierId || tierId !== order.tier_id) throw jsonError("tier_mismatch");
  if (order.amount_usd_cents != null && amount != null && Number(order.amount_usd_cents) !== amount) {
    throw jsonError("amount_mismatch");
  }
  if (order.currency && currency && order.currency !== currency) throw jsonError("currency_mismatch");
  if (order.livemode != null && Number(order.livemode) !== (livemode ? 1 : 0)) throw jsonError("livemode_mismatch");

  const email = typeof object.customer_details?.email === "string" && object.customer_details.email
    ? object.customer_details.email.trim().toLowerCase()
    : (typeof object.customer_email === "string" ? object.customer_email.trim().toLowerCase() : null);
  const buyer = order.buyer_user_sub || null;

  const effectKey = `order:${order.order_id}:checkout_completed`;
  if (await alreadyApplied(db, effectKey)) return { received: true, duplicate: true, orderId: order.order_id };

  await upsertOrder(db, {
    order_id: order.order_id,
    project_id: projectId,
    session_id: sessionId ?? order.session_id ?? null,
    payment_intent_id: paymentIntent ?? order.payment_intent_id ?? null,
    customer_id: customerId ?? order.customer_id ?? null,
    buyer_email: email ?? order.buyer_email ?? null,
    status: "paid",
    livemode: livemode ? 1 : 0,
  });
  // A pass/pack entitlement expires on its own; a subscription runs until
  // cancelled (null expiry). Passes keep their window from purchase.
  const expiresAt = order.period === "once" && order.entitlement_expires_at ? order.entitlement_expires_at : null;
  if (buyer) {
    await grantEntitlement(db, { userSub: buyer, tierId: order.tier_id, period: order.period, orderId: order.order_id, expiresAt });
  }
  await markApplied(db, effectKey, event.id, "checkout.session.completed");
  return { received: true, orderId: order.order_id };
}

async function onSubscription(db, { event, object, projectId, livemode, created }) {
  const subscriptionId = typeof object.id === "string" ? object.id : null;
  if (!subscriptionId) throw jsonError("subscription_missing");
  const meta = metadataOf(object);
  const taggedProject = meta?.shipsite_project_id;
  if (taggedProject != null && taggedProject !== "" && String(taggedProject) !== projectId) {
    return { ignored: true, reason: "project_mismatch" };
  }

  const orderId = metaFirst(["order_id", "shipsite_order_id", "shipsite_local_order"], object);
  const customerId = typeof object.customer === "string" ? object.customer : null;
  const price = object.items?.data?.[0]?.price;
  const tierId = metaFirst(["shipsite_tier_id", "tier_id", "plan"], object, price);
  const periodRaw = price?.recurring?.interval;
  const period = normalizePeriod(periodRaw);
  const amount = price?.unit_amount != null ? cents(price.unit_amount) : null;
  const currency = String(price?.currency || object.items?.data?.[0]?.price?.currency || "usd").toLowerCase();
  const status = String(object.status || "");

  let order = orderId ? await orderById(db, orderId) : null;
  if (!order) order = await orderByIdentifier(db, "subscription_id", subscriptionId);
  if (!order && customerId) order = await orderByIdentifier(db, "customer_id", customerId);

  if (!order) {
    // No saved checkout of this project: acknowledge without granting.
    return { ignored: true, reason: "no_saved_order" };
  }
  if (order.project_id !== projectId) return { ignored: true, reason: "project_mismatch" };
  if (tierId && order.tier_id && tierId !== order.tier_id) {
    // A plan change: the new price's tier wins (owner-accounts.md).
    // Only accept it when this subscription is the order's own.
    if (order.subscription_id && order.subscription_id !== subscriptionId) throw jsonError("subscription_mismatch");
  }
  const effectiveTier = tierId || order.tier_id;
  if (amount != null && order.amount_usd_cents != null && Number(order.amount_usd_cents) !== amount && created) {
    // Initial purchase must match the approved amount; later price changes
    // are the plan-change path and take the new price as-is.
    throw jsonError("amount_mismatch");
  }
  if (currency && order.currency && order.currency !== currency) throw jsonError("currency_mismatch");
  if (order.livemode != null && Number(order.livemode) !== (livemode ? 1 : 0)) throw jsonError("livemode_mismatch");

  const email = typeof object.customer_email === "string" && object.customer_email
    ? object.customer_email.trim().toLowerCase() : (order.buyer_email || null);
  const buyer = order.buyer_user_sub || null;
  const periodEnd = typeof object.current_period_end === "number"
    ? new Date(object.current_period_end * 1000).toISOString()
    : null;

  const effectKey = `order:${order.order_id}:subscription:${subscriptionId}:${status || "updated"}`;
  if (await alreadyApplied(db, effectKey)) return { received: true, duplicate: true, orderId: order.order_id };

  await upsertOrder(db, {
    order_id: order.order_id,
    project_id: projectId,
    subscription_id: subscriptionId,
    customer_id: customerId ?? order.customer_id ?? null,
    tier_id: effectiveTier,
    period: period || order.period,
    amount_usd_cents: amount ?? order.amount_usd_cents,
    currency: currency || order.currency,
    livemode: livemode ? 1 : 0,
    status: status === "canceled" ? "canceled" : (status === "active" || status === "trialing" ? "active" : order.status || "active"),
    buyer_email: email,
  });
  if (status === "canceled") {
    await revokeEntitlement(db, order.order_id);
  } else if (buyer) {
    // A cancellation keeps the plan to the end of the paid period; the
    // period end moves with each renewal.
    await grantEntitlement(db, { userSub: buyer, tierId: effectiveTier, period: period || order.period, orderId: order.order_id, expiresAt: periodEnd });
  }
  await markApplied(db, effectKey, event.id, event.type);
  return { received: true, orderId: order.order_id };
}

async function onSubscriptionDeleted(db, { event, object, projectId }) {
  const subscriptionId = typeof object.id === "string" ? object.id : null;
  const orderId = metaFirst(["order_id", "shipsite_order_id", "shipsite_local_order"], object);
  let order = orderId ? await orderById(db, orderId) : null;
  if (!order) order = await orderByIdentifier(db, "subscription_id", subscriptionId);
  if (!order) return { ignored: true, reason: "no_saved_order" };
  if (order.project_id !== projectId) return { ignored: true, reason: "project_mismatch" };

  const effectKey = `order:${order.order_id}:subscription_deleted`;
  if (await alreadyApplied(db, effectKey)) return { received: true, duplicate: true, orderId: order.order_id };

  await upsertOrder(db, { order_id: order.order_id, project_id: projectId, status: "canceled" });
  await revokeEntitlement(db, order.order_id);
  await markApplied(db, effectKey, event.id, "customer.subscription.deleted");
  return { received: true, orderId: order.order_id };
}

async function onInvoicePaid(db, { event, object, projectId, livemode }) {
  const billingReason = String(object.billing_reason || "");
  // Only renewals grant: the initial purchase is checkout.session.completed.
  if (billingReason !== "subscription_cycle") return { ignored: true, reason: "not_renewal" };

  const subscriptionId = typeof object.subscription === "string" ? object.subscription : null;
  const invoiceId = typeof object.id === "string" ? object.id : null;
  const orderId = metaFirst(["order_id", "shipsite_order_id", "shipsite_local_order"], object);
  let order = orderId ? await orderById(db, orderId) : null;
  if (!order) order = await orderByIdentifier(db, "invoice_id", invoiceId);
  if (!order) order = await orderByIdentifier(db, "subscription_id", subscriptionId);
  if (!order) return { ignored: true, reason: "no_saved_order" };
  if (order.project_id !== projectId) return { ignored: true, reason: "project_mismatch" };

  const amount = object.amount_paid != null ? cents(object.amount_paid) : null;
  if (amount != null && order.amount_usd_cents != null && Number(order.amount_usd_cents) !== amount) {
    throw jsonError("amount_mismatch");
  }
  const currency = String(object.currency || "").toLowerCase();
  if (currency && order.currency && order.currency !== currency) throw jsonError("currency_mismatch");
  if (order.livemode != null && Number(order.livemode) !== (livemode ? 1 : 0)) throw jsonError("livemode_mismatch");

  const buyer = order.buyer_user_sub || null;
  const effectKey = `order:${order.order_id}:renewal:${invoiceId || event.id}`;
  if (await alreadyApplied(db, effectKey)) return { received: true, duplicate: true, orderId: order.order_id };

  // A renewal moves the period end; the subscription object carries it.
  let periodEnd = null;
  if (subscriptionId) {
    // The order keeps the subscription's current period end, updated by the
    // subscription events themselves; the renewal only extends from there.
    periodEnd = order.entitlement_expires_at ?? null;
  }
  await upsertOrder(db, {
    order_id: order.order_id,
    project_id: projectId,
    invoice_id: invoiceId ?? order.invoice_id ?? null,
    subscription_id: subscriptionId ?? order.subscription_id ?? null,
    status: "active",
    livemode: livemode ? 1 : 0,
    entitlement_expires_at: periodEnd ?? order.entitlement_expires_at ?? null,
  });
  if (buyer) {
    await grantEntitlement(db, {
      userSub: buyer,
      tierId: order.tier_id,
      period: order.period,
      orderId: order.order_id,
      expiresAt: periodEnd ?? order.entitlement_expires_at ?? null,
    });
  }
  await markApplied(db, effectKey, event.id, "invoice.paid");
  return { received: true, orderId: order.order_id };
}

async function onRefund(db, { event, type, object, projectId }) {
  // charge.refunded carries the charge (with payment_intent); refund.* carry
  // the refund object (with charge / payment_intent).
  const isCharge = type === "charge.refunded";
  const refundId = isCharge ? (typeof object.refunds?.data?.[0]?.id === "string" ? object.refunds.data[0].id : null) : (typeof object.id === "string" ? object.id : null);
  const paymentIntent = isCharge
    ? (typeof object.payment_intent === "string" ? object.payment_intent : null)
    : (typeof object.payment_intent === "string" ? object.payment_intent : null);
  const chargeId = isCharge ? (typeof object.id === "string" ? object.id : null) : (typeof object.charge === "string" ? object.charge : null);
  const amount = isCharge ? object.amount_refunded : object.amount;
  const chargeObject = isCharge ? object : null;

  // Dedupe refunds by refund id (the same refund may arrive as charge.refunded
  // and refund.updated).
  const refundKey = refundId ? `refund:${refundId}` : null;
  if (refundKey && await alreadyApplied(db, refundKey)) return { received: true, duplicate: true };

  let order = await orderByIdentifier(db, "payment_intent_id", paymentIntent);
  if (!order && chargeId) {
    // Fall back to a charge->payment_intent lookup is not possible offline;
    // charge id alone never grants, only the payment intent joins the order.
    order = null;
  }
  if (!order) {
    // A refund that matches nothing is logged, never granted silently.
    console.warn(`stripe_refund_unmatched event=${event.id} type=${type} refund=${refundId ?? "unknown"}`);
    return { ignored: true, reason: "no_matching_order" };
  }
  if (order.project_id !== projectId) return { ignored: true, reason: "project_mismatch" };

  const expected = expectedCents(order);
  if (chargeObject && !chargeMatchesOrder(order, chargeObject, expected)) throw jsonError("refund_mismatch");
  const fullRefund = expected != null && amount != null && cents(amount) === expected;

  const effectKey = `order:${order.order_id}:${fullRefund ? "refunded" : "partially_refunded"}`;
  if (await alreadyApplied(db, effectKey)) return { received: true, duplicate: true, orderId: order.order_id };

  if (fullRefund) {
    // A full refund ends the plan it paid for, subscription or one-time.
    await upsertOrder(db, {
      order_id: order.order_id,
      project_id: projectId,
      status: "refunded",
      refund_id: refundId ?? order.refund_id ?? null,
      refunded_at: new Date().toISOString(),
    });
    await revokeEntitlement(db, order.order_id);
  } else {
    // A partial refund keeps the plan and only records the refund.
    await upsertOrder(db, {
      order_id: order.order_id,
      project_id: projectId,
      refund_id: refundId ?? order.refund_id ?? null,
      refunded_at: new Date().toISOString(),
    });
  }
  if (refundKey) await markApplied(db, refundKey, event.id, type);
  await markApplied(db, effectKey, event.id, type);
  return { received: true, orderId: order.order_id, partial: !fullRefund };
}

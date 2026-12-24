// Shared Stripe fulfillment for Song Genre Finder. fulfillStripeEvent(event,
// env) takes an ALREADY VERIFIED Stripe event (no Stripe-Signature or
// OWNER_RELAY_SECRET check inside) and does the DB writes:
//   - /api/pay/webhook verifies STRIPE_WEBHOOK_SECRET, then calls it;
//   - /api/pay/relay is verified by lib/shipsite-relay.mjs, then calls it.
// Dedupe is by Stripe event id AND by order/business effect, across both
// entry paths. {received:true} is returned only after the writes commit.
import { planByTierId } from "./plans.mjs";

const readyDb = new WeakMap();

async function ensureTables(db) {
  let pending = readyDb.get(db);
  if (!pending) {
    pending = (async () => {
      await db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_orders (
        order_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'stripe',
        tier_id TEXT NOT NULL,
        period TEXT,
        amount_usd REAL,
        currency TEXT,
        livemode INTEGER,
        buyer_email TEXT,
        subscription INTEGER NOT NULL DEFAULT 0,
        stripe_session_id TEXT,
        stripe_subscription_id TEXT,
        stripe_payment_intent TEXT,
        status TEXT NOT NULL DEFAULT 'granted',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      )`).run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsites_orders_session ON shipsite_orders(stripe_session_id)").run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsites_orders_intent ON shipsite_orders(stripe_payment_intent)").run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsites_orders_subscription ON shipsite_orders(stripe_subscription_id)").run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_fulfill_events (
        event_id TEXT PRIMARY KEY,
        order_id TEXT,
        event_type TEXT,
        processed_at_ms INTEGER NOT NULL
      )`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_entitlements (
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        order_id TEXT,
        expires_at TEXT,
        songs INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT,
        created_at_ms INTEGER NOT NULL
      )`).run();
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_shipsites_entitlements_project ON shipsite_entitlements(project_id, status)").run();
    })().catch((error) => { readyDb.delete(db); throw error; });
    readyDb.set(db, pending);
  }
  return pending;
}

function isoDaysFromNow(days) {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
}

function expiryFor(plan) {
  if (!plan) return null;
  if (plan.period === "once") return plan.pass_days ? isoDaysFromNow(plan.pass_days) : null;
  return plan.period === "year" ? isoDaysFromNow(365) : isoDaysFromNow(31);
}

function centsToUsd(cents) {
  const n = Number(cents);
  return Number.isFinite(n) ? n / 100 : null;
}

async function recordEvent(db, event, orderId) {
  await db.prepare("INSERT OR IGNORE INTO shipsite_fulfill_events (event_id,order_id,event_type,processed_at_ms) VALUES (?,?,?,?)")
    .bind(event.id, orderId ?? null, String(event.type || "").slice(0, 120), Date.now()).run();
}

async function orderAlreadyDone(db, orderId, doneStatuses) {
  const row = await db.prepare("SELECT status FROM shipsite_orders WHERE order_id=?").bind(orderId).first();
  return Boolean(row && doneStatuses.includes(String(row.status)));
}

/** Grant (or extend) the entitlement a completed order earns. */
async function grantEntitlement(db, projectId, order) {
  const plan = planByTierId(order.tier_id);
  await db.prepare(
    "INSERT INTO shipsite_entitlements (project_id,kind,order_id,expires_at,songs,status,source,created_at_ms) VALUES (?,?,?,?,?,'active','stripe',?)"
  ).bind(
    projectId,
    order.tier_id,
    order.order_id,
    expiryFor(plan),
    plan?.songs_per_pass ?? plan?.songs_per_pack ?? null,
    Date.now(),
  ).run();
}

export async function fulfillStripeEvent(event, env) {
  if (!env?.DB) throw new Error("fulfill_db_missing");
  const db = env.DB;
  const projectId = env.SHIPSITE_PROJECT_ID ?? "";
  if (!projectId) throw new Error("project_id_missing");
  await ensureTables(db);

  const type = typeof event?.type === "string" ? event.type : "";
  const object = event?.data?.object ?? {};
  const meta = object?.metadata ?? {};
  const tagged = meta?.shipsite_project_id;

  // Dedupe by Stripe event id across webhook and relay alike.
  try {
    const seen = await db.prepare("SELECT event_id FROM shipsite_fulfill_events WHERE event_id=?").bind(event.id).first();
    if (seen) return { received: true, duplicate: true };
  } catch { /* a failed dedupe read must not silently skip the writes */ }

  // Not tagged for this project: acknowledge without side effects.
  if (tagged != null && tagged !== "" && String(tagged) !== projectId) {
    await recordEvent(db, event, null);
    return { received: true, ignored: "project_mismatch" };
  }
  const orderId = typeof meta?.shipsite_order_id === "string" ? meta.shipsite_order_id : "";
  const tierId = typeof meta?.shipsite_tier_id === "string" ? meta.shipsite_tier_id : "";

  if (type === "checkout.session.completed") {
    if (!orderId || !tierId) {
      // A checkout this project never saved: acknowledge, no grant.
      await recordEvent(db, event, orderId || null);
      return { received: true, ignored: "untagged" };
    }
    const plan = planByTierId(tierId);
    if (!plan || plan.purchasable === false) {
      // Unknown tier (or sales still paused): reject, never grant.
      await recordEvent(db, event, orderId);
      return { received: true, rejected: "unknown_tier" };
    }
    const isSubscription = object?.mode === "subscription" || Boolean(object?.subscription);
    const period = plan.period === "once" ? "once" : plan.period;
    const alreadyGranted = await orderAlreadyDone(db, orderId, ["granted"]);
    if (alreadyGranted) {
      await recordEvent(db, event, orderId);
      return { received: true, duplicate: true };
    }
    await db.prepare(`INSERT INTO shipsite_orders (order_id,project_id,provider,tier_id,period,amount_usd,currency,livemode,buyer_email,subscription,stripe_session_id,stripe_subscription_id,stripe_payment_intent,status,created_at_ms,updated_at_ms)
      VALUES (?,?, 'stripe', ?,?,?,?,?,?,?,?,?,?, 'granted', ?, ?)
      ON CONFLICT(order_id) DO NOTHING`).bind(
      orderId, projectId, tierId, period, centsToUsd(object?.amount_total), object?.currency ?? null,
      event.livemode === true ? 1 : 0,
      object?.customer_details?.email ?? object?.customer_email ?? null,
      isSubscription ? 1 : 0,
      typeof object?.id === "string" ? object.id : null,
      typeof object?.subscription === "string" ? object.subscription : null,
      typeof object?.payment_intent === "string" ? object.payment_intent : null,
      Date.now(), Date.now(),
    ).run();
    await grantEntitlement(db, projectId, { order_id: orderId, tier_id: tierId });
    await recordEvent(db, event, orderId);
    return { received: true };
  }

  if (type === "invoice.payment_succeeded" && orderId && tierId) {
    const plan = planByTierId(tierId);
    if (!plan) {
      await recordEvent(db, event, orderId);
      return { received: true, rejected: "unknown_tier" };
    }
    // A renewal extends the subscription: a new entitlement row from today.
    await db.prepare(
      "INSERT INTO shipsite_entitlements (project_id,kind,order_id,expires_at,songs,status,source,created_at_ms) VALUES (?,?,?,?,?,'active','stripe',?)"
    ).bind(projectId, tierId, orderId, expiryFor(plan), plan.songs_per_pass ?? plan.songs_per_pack ?? null, Date.now()).run();
    await recordEvent(db, event, orderId);
    return { received: true };
  }

  if (type === "charge.refunded") {
    const pi = typeof object?.payment_intent === "string" ? object.payment_intent : "";
    const row = pi
      ? await db.prepare("SELECT order_id,status FROM shipsite_orders WHERE stripe_payment_intent=? LIMIT 1").bind(pi).first()
      : (orderId ? await db.prepare("SELECT order_id,status FROM shipsite_orders WHERE order_id=? LIMIT 1").bind(orderId).first() : null);
    if (!row) {
      await recordEvent(db, event, orderId || null);
      return { received: true, ignored: "no_order" };
    }
    if (String(row.status) === "refunded") {
      await recordEvent(db, event, row.order_id);
      return { received: true, duplicate: true };
    }
    await db.prepare("UPDATE shipsite_orders SET status='refunded', updated_at_ms=? WHERE order_id=?").bind(Date.now(), row.order_id).run();
    await db.prepare("UPDATE shipsite_entitlements SET status='revoked' WHERE order_id=? AND status='active'").bind(row.order_id).run();
    await recordEvent(db, event, row.order_id);
    return { received: true };
  }

  if (type === "customer.subscription.deleted") {
    const subId = typeof object?.id === "string" ? object.id : "";
    const row = subId
      ? await db.prepare("SELECT order_id,status FROM shipsite_orders WHERE stripe_subscription_id=? LIMIT 1").bind(subId).first()
      : null;
    if (!row) {
      await recordEvent(db, event, null);
      return { received: true, ignored: "no_order" };
    }
    if (String(row.status) !== "revoked") {
      await db.prepare("UPDATE shipsite_orders SET status='revoked', updated_at_ms=? WHERE order_id=?").bind(Date.now(), row.order_id).run();
      await db.prepare("UPDATE shipsite_entitlements SET status='revoked' WHERE order_id=? AND status='active'").bind(row.order_id).run();
    }
    await recordEvent(db, event, row.order_id);
    return { received: true };
  }

  // Unrelated notification: acknowledge without side effects.
  await recordEvent(db, event, orderId || null);
  return { received: true, ignored: true };
}

/** Verify a Stripe-Signature header against the raw body (t=…,v1=…). */
export async function verifyStripeSignature(header, rawBody, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof header !== "string" || typeof rawBody !== "string" || typeof secret !== "string" || !secret) return false;
  const parts = Object.fromEntries(
    header.split(",").map((piece) => piece.trim().split("=", 2)).filter((pair) => pair.length === 2),
  );
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || Math.abs(nowSec - timestamp) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`));
  const expected = [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (parts.v1 || "") === expected;
}

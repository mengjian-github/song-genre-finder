// Offline test of the shared fulfillStripeEvent path: the site's own
// fulfillment, order and entitlement rules, with an in-memory D1-shaped stub.
// No network, no Stripe credentials, no hosted checkout.
//
// Run: node -r ./scripts/run-mjs.mjs scripts/test-stripe-fulfill-offline.mjs
import { fulfillStripeEvent } from "../backend/stripe-fulfill.mjs";

const PROJECT = "prj-4aa0aa5a-eb2-song-genre-find";

// In-memory D1 stub with the three tables the fulfillment writes.
function makeDb() {
  const sessions = new Map();
  const entitlements = new Map();
  const orders = new Map();
  const events = new Set();
  const order = { seq: 0 };
  const decode = (v) => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (typeof v !== "string") return v;
    try { return JSON.parse(v); } catch { return v; }
  };
  const tableOf = (sql) => {
    if (sql.includes("shipsite_sessions")) return sessions;
    if (sql.includes("shipsite_entitlements")) return entitlements;
    if (sql.includes("shipsite_orders")) return orders;
    if (sql.includes("shipsite_events")) return events;
    return null;
  };
  return {
    sessions, entitlements, orders, events,
    prepare(sql) {
      const upper = sql.toUpperCase();
      const table = tableOf(sql);
      return {
        bind(...args) {
          return {
            async first() {
              if (upper.includes("INSERT OR IGNORE INTO SHIPSITE_EVENTS")) {
                if (events.has(args[0])) return null;
                events.add(args[0]);
                return { id: ++order.seq };
              }
              if (!table) return null;
              if (upper.startsWith("SELECT")) {
                const key = String(args[0]);
                const row = table.get(key);
                return row ? { ...row } : null;
              }
              return null;
            },
            async run() {
              if (upper.includes("UPDATE SHIPSITE_SESSIONS")) {
                sessions.set(String(args[0]), { ...sessions.get(String(args[0])), revoked_at: args[1] });
                return { success: true };
              }
              if (upper.includes("UPDATE SHIPSITE_ENTITLEMENTS")) {
                entitlements.set(String(args[0]), { ...entitlements.get(String(args[0])), status: args[1] });
                return { success: true };
              }
              if (upper.includes("DELETE FROM SHIPSITE_ORDERS")) {
                orders.delete(String(args[0]));
                return { success: true };
              }
              if (upper.includes("INSERT OR IGNORE INTO SHIPSITE_ORDERS")) {
                const row = {
                  id: args[0], project_id: args[1], provider: args[2], mode: args[3], order_id: args[4],
                  provider_order_id: args[5], user_sub: args[6], user_email: args[7], tier_id: args[8],
                  price_id: args[9], amount_cents: args[10], currency: args[11], livemode: args[12],
                  status: args[13], kind: args[14], provider_refund_id: args[15],
                  refund_amount_cents: args[16], payload: decode(args[17]), created_at: args[18], updated_at: args[19],
                };
                if (orders.has(row.id)) return { success: true };
                orders.set(row.id, row);
                return { success: true };
              }
              if (upper.includes("INSERT OR IGNORE INTO SHIPSITE_ENTITLEMENTS")) {
                const row = {
                  id: args[0], user_sub: args[1], project_id: args[2], provider: args[3], mode: args[4],
                  tier_id: args[5], price_id: args[6], period: args[7], status: args[8],
                  subscription_id: args[9], entitlement_expires_at: args[10],
                  created_at: args[11], updated_at: args[12],
                };
                if (entitlements.has(row.id)) return { success: true };
                entitlements.set(row.id, row);
                return { success: true };
              }
              return { success: true };
            },
            async all() { return { results: [] }; },
          };
        },
      };
    },
  };
}

const env = {
  DB: makeDb(),
  SHIPSITE_PROJECT_ID: PROJECT,
  SHIPSITE_ENVIRONMENT: "preview",
};

let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}: ${error && error.message ? error.message : error}`);
  }
};
const assert = (condition, message) => { if (!condition) throw new Error(message); };

const baseEvent = (id, type, data) => ({ id, type, data, object: "event" });

await check("checkout.session.completed grants the entitlement and records the order", async () => {
  const event = baseEvent("evt_checkout_1", "checkout.session.completed", {
    mode: "subscription",
    metadata: {
      shipsite_project_id: PROJECT, order_id: "ord_1", shipsite_tier_id: "pro",
      price_id: "price_pro_test", period: "month",
    },
    payment_intent: { id: "pi_1", amount: 900, currency: "usd" },
    subscription: { id: "sub_1" },
    customer_details: { email: "buyer@example.com" },
  });
  const result = await fulfillStripeEvent(event, env);
  assert(result.received === true, JSON.stringify(result));
  const order = env.DB.orders.get("stripe:ord_1");
  assert(order, "no order row");
  assert(order.tier_id === "pro", `tier ${order.tier_id}`);
  assert(order.amount_cents === 900, `amount ${order.amount_cents}`);
  assert(order.currency === "usd", `currency ${order.currency}`);
  assert(order.status === "paid", `status ${order.status}`);
  const ent = env.DB.entitlements.get(`stripe:sub_1`);
  assert(ent, "no entitlement row");
  assert(ent.tier_id === "pro", `entitlement tier ${ent.tier_id}`);
  assert(ent.status === "active", `entitlement status ${ent.status}`);
});

await check("the same event id is deduped (no second grant, no second order)", async () => {
  const before = { orders: env.DB.orders.size, ents: env.DB.entitlements.size };
  const event = baseEvent("evt_checkout_1", "checkout.session.completed", {
    mode: "subscription",
    metadata: { shipsite_project_id: PROJECT, order_id: "ord_1", shipsite_tier_id: "pro", price_id: "price_pro_test", period: "month" },
    payment_intent: { id: "pi_1", amount: 900, currency: "usd" },
    subscription: { id: "sub_1" },
    customer_details: { email: "buyer@example.com" },
  });
  const result = await fulfillStripeEvent(event, env);
  assert(result.received === true, JSON.stringify(result));
  assert(env.DB.orders.size === before.orders, "duplicate event created another order");
  assert(env.DB.entitlements.size === before.ents, "duplicate event created another entitlement");
});

await check("a different event for the same order is deduped by business effect", async () => {
  const before = env.DB.orders.size;
  const event = baseEvent("evt_checkout_2", "checkout.session.completed", {
    mode: "subscription",
    metadata: { shipsite_project_id: PROJECT, order_id: "ord_1", shipsite_tier_id: "pro", price_id: "price_pro_test", period: "month" },
    payment_intent: { id: "pi_1", amount: 900, currency: "usd" },
    subscription: { id: "sub_1" },
    customer_details: { email: "buyer@example.com" },
  });
  const result = await fulfillStripeEvent(event, env);
  assert(result.received === true, JSON.stringify(result));
  assert(env.DB.orders.size === before, "second event for the same order created another order");
});

await check("a project metadata mismatch is rejected (no side effects)", async () => {
  const before = { orders: env.DB.orders.size, ents: env.DB.entitlements.size };
  const event = baseEvent("evt_mismatch_1", "checkout.session.completed", {
    mode: "subscription",
    metadata: { shipsite_project_id: "prj-someone-else", order_id: "ord_x", shipsite_tier_id: "pro" },
    payment_intent: { id: "pi_x", amount: 900, currency: "usd" },
    subscription: { id: "sub_x" },
  });
  let threw = false;
  try { await fulfillStripeEvent(event, env); } catch { threw = true; }
  assert(threw, "project mismatch was not rejected");
  assert(env.DB.orders.size === before.orders, "mismatch wrote an order");
  assert(env.DB.entitlements.size === before.ents, "mismatch wrote an entitlement");
});

await check("a refund event refunds the order and revokes the entitlement", async () => {
  const event = baseEvent("evt_refund_1", "charge.refunded", {
    id: "ch_1",
    amount_refunded: 900,
    currency: "usd",
    metadata: { shipsite_project_id: PROJECT, order_id: "ord_1", shipsite_tier_id: "pro" },
    refunds: { data: [{ id: "re_1", amount: 900 }] },
    subscription: "sub_1",
  });
  const result = await fulfillStripeEvent(event, env);
  assert(result.received === true, JSON.stringify(result));
  const order = env.DB.orders.get("stripe:ord_1");
  assert(order.status === "refunded", `order status ${order.status}`);
  const ent = env.DB.entitlements.get("stripe:sub_1");
  assert(ent.status === "revoked", `entitlement status ${ent.status}`);
});

await check("the same refund id is deduped", async () => {
  const event = baseEvent("evt_refund_2", "charge.refunded", {
    id: "ch_1",
    amount_refunded: 900,
    currency: "usd",
    metadata: { shipsite_project_id: PROJECT, order_id: "ord_1", shipsite_tier_id: "pro" },
    refunds: { data: [{ id: "re_1", amount: 900 }] },
    subscription: "sub_1",
  });
  const result = await fulfillStripeEvent(event, env);
  assert(result.received === true, JSON.stringify(result));
  assert(env.DB.orders.get("stripe:ord_1").status === "refunded", "refund not idempotent");
});

await check("an unknown event type is acknowledged without side effects", async () => {
  const before = { orders: env.DB.orders.size, ents: env.DB.entitlements.size };
  const result = await fulfillStripeEvent(baseEvent("evt_other_1", "invoice.paid", { object: {} }), env);
  assert(result.received === true, JSON.stringify(result));
  assert(env.DB.orders.size === before.orders, "unknown event wrote an order");
  assert(env.DB.entitlements.size === before.ents, "unknown event wrote an entitlement");
});

console.log("offline fulfillStripeEvent test complete");
if (failures > 0) {
  console.error(`${failures} assertion(s) failed`);
  process.exit(1);
}
console.log("offline fulfillStripeEvent test passed");

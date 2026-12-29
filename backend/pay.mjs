// Song Genre Finder's own selling routes: Stripe hosted checkout, webhook
// fulfillment and entitlement use, built on the pricing contract's tiers.
// The page amounts are the source of truth; the Worker never reprices.
//   GET  /api/pay/status  -> keysBound / mode / project / products
//   GET  /api/pay/plan    -> tiers from the contract
//   GET  /api/pay/checkout?plan=<tier id> -> Stripe hosted checkout (303)
//   GET  /api/pay/return?order=<order id> -> server-side verification + grant
//   GET  /api/pay/portal  -> Stripe billing portal (cancel / manage)
//   POST /api/pay/webhook -> signature-verified, deduped, atomic grants

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const redirect = (location, extraHeaders = {}) =>
  new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", ...extraHeaders } });

// One entry per tier the pages sell. price_var names the wrangler var that
// holds this environment's Stripe Price id (test ids on preview, live ids on
// production), so production always charges with the live ids.
const SELLABLE = {
  pro: { price_var: "PRICE_PRO", period: "month", mode: "subscription", amount_usd: 9, intro_usd: 4.5, intro: true },
  "pro-annual": { price_var: "PRICE_PRO_ANNUAL", period: "year", mode: "subscription", amount_usd: 90 },
  studio: { price_var: "PRICE_STUDIO", period: "month", mode: "subscription", amount_usd: 20, intro_usd: 10, intro: true },
  "studio-annual": { price_var: "PRICE_STUDIO_ANNUAL", period: "year", mode: "subscription", amount_usd: 198 },
  "pass-14": { price_var: "PRICE_PASS_14", period: "once", mode: "payment", amount_usd: 7, pass_days: 14 },
  "pack-50": { price_var: "PRICE_PACK_50", period: "once", mode: "payment", amount_usd: 10 },
};

export const PLAN_TIERS = [
  { tier_id: "free", name: "Free", price_usd: 0, period: "month", songs_per_month: 5, files_per_run: 1, csv_export: false, purchasable: false },
  { tier_id: "pro", name: "Pro", price_usd: 9, intro_price_usd: 4.5, period: "month", songs_per_month: 150, files_per_run: 10, csv_export: true, purchasable: true },
  { tier_id: "studio", name: "Studio", price_usd: 20, intro_price_usd: 10, period: "month", songs_per_month: 600, files_per_run: 50, csv_export: true, seats: 3, purchasable: true },
  { tier_id: "pro-annual", name: "Pro yearly", price_usd: 90, period: "year", songs_per_month: 150, files_per_run: 10, csv_export: true, purchasable: true },
  { tier_id: "studio-annual", name: "Studio yearly", price_usd: 198, period: "year", songs_per_month: 600, files_per_run: 50, csv_export: true, seats: 3, purchasable: true },
  { tier_id: "pass-14", name: "14-Day Pass", price_usd: 7, period: "once", songs_per_pass: 60, pass_days: 14, files_per_run: 10, csv_export: true, purchasable: true },
  { tier_id: "pack-50", name: "50 Songs", price_usd: 10, period: "once", songs_per_pack: 50, files_per_run: 10, csv_export: true, purchasable: true },
];

export function payKey(env) {
  return env.SHIPSITE_ENVIRONMENT === "production"
    ? env.PAYMENT_SECRET_KEY
    : env.PAYMENT_TEST_SECRET_KEY || env.PAYMENT_SECRET_KEY;
}

function payMode(env) {
  const key = payKey(env);
  if (!key || !String(key).startsWith("sk_")) return "setup";
  return String(key).startsWith("sk_live_") || String(key).startsWith("rk_live_") ? "live" : "test";
}

export function productIds(env) {
  return Object.keys(SELLABLE)
    .map((tier) => ({ tier, price: env[SELLABLE[tier].price_var] ?? null }))
    .filter((p) => p.price);
}

// --- session -----------------------------------------------------------------
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// The platform's auth module sets the HttpOnly shipsite_session cookie; the
// session row carries the client_ref (row id) entitlements are granted to.
export async function readSession(env, request) {
  if (!env.DB) return null;
  const cookie = request.headers.get("Cookie") || "";
  const raw = cookie.split(/;\s*/).find((c) => c.startsWith("shipsite_session="));
  if (!raw) return null;
  const token = decodeURIComponent(raw.slice("shipsite_session=".length));
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare("SELECT id, user_sub, user_email FROM shipsite_sessions WHERE token_hash=? LIMIT 1")
    .bind(tokenHash)
    .first();
  return row || null;
}

// --- stripe rest client (form-encoded; no SDK in the worker) -------------------
export async function stripeCall(env, path, params) {
  const key = payKey(env);
  if (!key) return { status: 0, data: { error: { message: "payment_key_missing" } } };
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    body.append(k, String(v));
  }
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  let data = null;
  try { data = await res.json(); } catch { data = {}; }
  return { status: res.status, data };
}

// --- orders -------------------------------------------------------------------
function orderId() {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  return `ord_${hex}`;
}

async function recordEvent(env, name, props) {
  try {
    const enriched = { ...props };
    if (env.SHIPSITE_EVENT_VERSION) enriched.site_version_id = env.SHIPSITE_EVENT_VERSION;
    await env.DB.prepare("INSERT INTO shipsite_events (sid, name, path, props) VALUES (?, ?, ?, ?)")
      .bind(null, name.slice(0, 200), "/api/pay/checkout", JSON.stringify(enriched))
      .run();
  } catch { /* analytics must never block a purchase */ }
}

async function ensurePayTables(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS shipsite_orders (
      id TEXT PRIMARY KEY,
      merchant_ref TEXT UNIQUE NOT NULL,
      project TEXT NOT NULL,
      mode TEXT NOT NULL,
      tier_id TEXT NOT NULL,
      period TEXT NOT NULL,
      amount_usd REAL NOT NULL,
      intro_usd REAL,
      currency TEXT NOT NULL DEFAULT 'usd',
      user_sub TEXT,
      client_ref TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      stripe_session_id TEXT,
      stripe_payment_intent TEXT,
      stripe_subscription_id TEXT,
      stripe_customer_id TEXT,
      created_ms INTEGER NOT NULL,
      updated_ms INTEGER
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS shipsite_pay_events (
      event_id TEXT PRIMARY KEY,
      kind TEXT,
      order_id TEXT,
      processed_ms INTEGER NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS shipsite_plans (
      client_ref TEXT NOT NULL,
      tier TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      current_period_end INTEGER,
      order_id TEXT,
      user_sub TEXT,
      updated_ms INTEGER NOT NULL,
      PRIMARY KEY (client_ref, tier)
    )`),
  ]);
}

// Atomic, idempotent grant keyed by (client_ref, tier): duplicate webhook
// deliveries and duplicate returns insert one row.
async function grantOrder(env, order, periodEndMs) {
  await ensurePayTables(env);
  if (!order.client_ref) return false;
  await env.DB.prepare(
    `INSERT INTO shipsite_plans (client_ref, tier, status, current_period_end, order_id, user_sub, updated_ms)
     VALUES (?, ?, 'active', ?, ?, ?, ?)
     ON CONFLICT (client_ref, tier) DO NOTHING`
  )
    .bind(order.client_ref, order.tier_id, periodEndMs ?? null, order.id, order.user_sub ?? null, Date.now())
    .run();
  return true;
}

async function revokeOrder(env, order) {
  if (!order) return;
  await env.DB.prepare("UPDATE shipsite_plans SET status='revoked', updated_ms=? WHERE order_id=?")
    .bind(Date.now(), order.id)
    .run();
}

function passExpiry(order) {
  if (order.period !== "once") return null;
  const days = SELLABLE[order.tier_id]?.pass_days;
  return days ? Date.now() + days * 86400000 : null;
}

// --- handlers -----------------------------------------------------------------
export async function handlePayStatus(request, env) {
  const keysBound = Boolean(payKey(env) && String(payKey(env)).startsWith("sk_"));
  return json({
    keysBound,
    mode: payMode(env),
    ready: keysBound,
    project: env.SHIPSITE_PROJECT_ID ?? null,
    products: productIds(env).map((p) => p.price),
  });
}

export async function handlePayPlan(request, env) {
  const free = { songs_per_month: 5, files_per_run: 1, csv_export: false };
  const session = await readSession(env, request).catch(() => null);
  if (!session) {
    // A cookie-free visitor sees only the free plan and its public limits;
    // buyer identity and private grants stay behind verification.
    return json({
      monetization_model: "paid_product",
      plans: [PLAN_TIERS[0]],
      free,
    });
  }
  return json({
    monetization_model: "paid_product",
    plans: PLAN_TIERS,
    free,
    viewer: { email: session.user_email ?? null, client_ref: session.id },
  });
}

export async function handlePayCheckout(request, env) {
  const url = new URL(request.url);
  const tierId = url.searchParams.get("plan") || "";
  const tier = SELLABLE[tierId];
  if (!tier) return json({ ok: false, error: "unknown_plan", plan: tierId || null }, 400);
  // A wrong period must never silently buy the other billing period.
  const askedPeriod = url.searchParams.get("period");
  if (askedPeriod && askedPeriod !== tier.period) return json({ ok: false, error: "wrong_period", plan: tierId, period: askedPeriod }, 400);

  const key = payKey(env);
  if (!key || !String(key).startsWith("sk_")) return json({ ok: false, error: "payment_key_missing" }, 503);
  const priceId = env[tier.price_var];
  if (!priceId) return json({ ok: false, error: "missing_price", plan: tierId }, 503);

  const session = await readSession(env, request);
  if (!session) {
    const back = encodeURIComponent(url.pathname + url.search);
    return redirect(`/api/auth/google/start?returnTo=${back}`);
  }

  await ensurePayTables(env);
  const id = orderId();
  const merchantRef = `sgf_${id.slice(4)}`;
  await env.DB.prepare(
    `INSERT INTO shipsite_orders (id, merchant_ref, project, mode, tier_id, period, amount_usd, intro_usd,
      currency, user_sub, client_ref, status, created_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'usd', ?, ?, 'pending', ?)`
  )
    .bind(id, merchantRef, env.SHIPSITE_PROJECT_ID ?? "", payMode(env), tierId, tier.period, tier.amount_usd,
      tier.intro_usd ?? null, session.user_sub, session.id, Date.now())
    .run();

  const origin = url.origin;
  const params = {
    mode: tier.mode,
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": 1,
    client_reference_id: id,
    success_url: `${origin}/pricing/?checkout=return&order=${id}`,
    cancel_url: `${origin}/pricing/?checkout=cancelled`,
    "metadata[project]": env.SHIPSITE_PROJECT_ID ?? "",
    "metadata[tier_id]": tierId,
    "metadata[order_id]": id,
    "metadata[merchant_ref]": merchantRef,
    "metadata[user_sub]": session.user_sub,
  };
  if (session.user_email) params.customer_email = session.user_email;
  // First-time intro price: the promotion code is restricted to a customer's
  // first purchase on the platform, so a cancelled buyer cannot buy it again.
  if (tier.intro && env.INTRO_PROMO_CODE) params["discounts[0][promotion_code]"] = env.INTRO_PROMO_CODE;
  if (tier.intro && env.INTRO_COUPON_ID) params["discounts[0][coupon]"] = env.INTRO_COUPON_ID;

  const { status, data } = await stripeCall(env, "checkout/sessions", params);
  if (status !== 200 || !data?.url) {
    await env.DB.prepare("UPDATE shipsite_orders SET status='failed', updated_ms=? WHERE id=?").bind(Date.now(), id).run();
    return json({ ok: false, error: "checkout_create_failed", detail: data?.error?.message ?? `stripe_${status}` }, 502);
  }
  await env.DB.prepare("UPDATE shipsite_orders SET stripe_session_id=?, updated_ms=? WHERE id=?")
    .bind(data.id, Date.now(), id)
    .run();
  await recordEvent(env, "checkout_started", {
    order_id: id, tier: tierId, period: tier.period, amount_usd: tier.amount_usd, provider: "stripe",
  });
  return redirect(data.url);
}

export async function handlePayReturn(request, env) {
  const url = new URL(request.url);
  const id = url.searchParams.get("order") || "";
  if (!env.DB) return json({ ok: false, error: "storage_unavailable" }, 503);
  await ensurePayTables(env);
  const order = await env.DB.prepare("SELECT * FROM shipsite_orders WHERE id=?").bind(id).first();
  if (!order || order.status === "failed") return redirect(`${url.origin}/pricing/?checkout=unknown_order`);
  // Verified buyer recovery on return: an order bound to a session this
  // browser has lost signs the buyer back in and comes straight back here.
  // It never hands the order to whoever opens the link (no shared guest access).
  const session = await readSession(env, request);
  if (order.client_ref && !session) {
    return redirect(`/api/auth/google/start?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
  }
  if (order.client_ref && session.id !== order.client_ref) {
    return redirect(`${url.origin}/pricing/?checkout=wrong_buyer`);
  }
  if (order.status === "refunded") return redirect(`${url.origin}/pricing/?checkout=refunded`);
  if (order.status !== "paid") {
    if (!order.stripe_session_id) return redirect(`${url.origin}/pricing/?checkout=pending`);
    // Server-side retrieval of the exact original checkout; a network or
    // Stripe failure leaves the order pending so the next visit retries.
    let data = null;
    try {
      const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(order.stripe_session_id)}`, {
        headers: { Authorization: `Bearer ${payKey(env)}` },
      });
      data = await res.json();
    } catch {
      return redirect(`${url.origin}/pricing/?checkout=pending`);
    }
    // "complete" alone is not a payment: an async session completes before it
    // is paid. Grant only on a settled, paid checkout that matches this
    // project, this order, this environment's mode and the approved amount.
    const settled = data && data.status === "complete" && data.payment_status === "paid";
    const paidAmount = data && typeof data.amount_total === "number" ? data.amount_total / 100 : null;
    const amountOk = paidAmount !== null && (paidAmount === order.amount_usd || paidAmount === order.intro_usd);
    const meta = (data && data.metadata) || {};
    const projectOk = meta.project === env.SHIPSITE_PROJECT_ID && meta.order_id === order.id;
    const modeOk = typeof (data && data.livemode) !== "boolean" || data.livemode === (order.mode === "live");
    if (!settled || !amountOk || !projectOk || !modeOk) {
      return redirect(`${url.origin}/pricing/?checkout=pending`);
    }
    await env.DB.prepare(
      "UPDATE shipsite_orders SET status='paid', stripe_payment_intent=?, stripe_subscription_id=?, stripe_customer_id=?, updated_ms=? WHERE id=? AND status!='paid'"
    )
      .bind(data.payment_intent ?? null, data.subscription ?? null, data.customer ?? null, Date.now(), id)
      .run();
    const fresh = await env.DB.prepare("SELECT * FROM shipsite_orders WHERE id=?").bind(id).first();
    await grantOrder(env, fresh, passExpiry(fresh));
    await recordEvent(env, "purchase_completed", { order_id: id, tier: fresh.tier_id, amount_usd: paidAmount ?? fresh.amount_usd, provider: "stripe" });
  }
  return redirect(`${url.origin}/pricing/?checkout=success&plan=${order.tier_id}`);
}

export async function handlePayPortal(request, env) {
  if (request.method !== "GET" && request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const url = new URL(request.url);
  const origin = url.origin;
  const session = await readSession(env, request);
  if (!session) {
    // Plain links (GET) sign in and return to the portal; fetch POSTs get JSON status.
    const start = `/api/auth/google/start?returnTo=${encodeURIComponent("/api/pay/portal")}`;
    if (request.method === "GET") return new Response(null, { status: 302, headers: { Location: `${origin}${start}`, "Cache-Control": "no-store" } });
    return json({ ok: false, error: "sign_in_required", url: `${origin}${start}` }, 401);
  }
  await ensurePayTables(env);
  const order = await env.DB.prepare(
    "SELECT stripe_customer_id FROM shipsite_orders WHERE user_sub=? AND stripe_customer_id IS NOT NULL ORDER BY created_ms DESC LIMIT 1"
  )
    .bind(session.user_sub)
    .first();
  if (!order?.stripe_customer_id) {
    if (request.method === "GET") return new Response(null, { status: 302, headers: { Location: `${origin}/pricing/?billing=no_subscription`, "Cache-Control": "no-store" } });
    return json({ ok: false, error: "no_billing_account" }, 404);
  }
  const { status, data } = await stripeCall(env, "billing_portal/sessions", {
    customer: order.stripe_customer_id,
    return_url: `${origin}/pricing/`,
  });
  if (status !== 200 || !data?.url) {
    if (request.method === "GET") return new Response(null, { status: 302, headers: { Location: `${origin}/pricing/?billing=portal_unavailable`, "Cache-Control": "no-store" } });
    return json({ ok: false, error: "portal_failed" }, 502);
  }
  return new Response(null, { status: 302, headers: { Location: data.url, "Cache-Control": "no-store" } });
}

// --- webhook ------------------------------------------------------------------
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyStripeSignature(env, request, payload) {
  const secret = env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) return false;
  const header = request.headers.get("Stripe-Signature") || "";
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  const expected = Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(expected, v1);
}

async function markEvent(env, eventId, kind, orderIdValue) {
  try {
    await env.DB.prepare("INSERT INTO shipsite_pay_events (event_id, kind, order_id, processed_ms) VALUES (?, ?, ?, ?)")
      .bind(eventId, kind, orderIdValue ?? null, Date.now())
      .run();
    return true;
  } catch {
    return false; // duplicate delivery: already processed
  }
}

export async function handlePayWebhook(request, env) {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const payload = await request.text();
  const ok = await verifyStripeSignature(env, request, payload);
  if (!ok) return json({ ok: false, error: "invalid_signature" }, 400);
  let event;
  try { event = JSON.parse(payload); } catch { return json({ ok: false, error: "invalid_payload" }, 400); }
  // The direct webhook and the platform relay share one fulfillment handler.
  // Process first (idempotent), mark the event only on success, so a failed
  // write is retried by Stripe instead of being deduped away.
  const result = await fulfillStripeEvent(event, env);
  if (result && typeof result === "object" && result.error) return json({ ok: false, error: "fulfillment_failed" }, 503);
  return json({ received: true, ...result });
}

// Shared fulfillment for one verified Stripe event: called by the site's
// direct webhook and by the platform's relay (which verified the signature
// itself). Returns result flags, or { error: true } when a write failed and
// the delivery should be retried. Grants only settled payments that match
// this project, order, mode and amount; leaves unpaid, refunded, mismatched
// and unverifiable orders ungranted.
export async function fulfillStripeEvent(event, env) {
  if (!env.DB || !event?.id || !event?.type) return { received: true };

  // Acknowledge unrelated notifications without side effects.
  const relevant = event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded" ||
    event.type === "charge.refunded" ||
    event.type === "customer.subscription.deleted";
  if (!relevant) return { received: true, ignored: event.type };

  await ensurePayTables(env);
  const obj = event.data?.object ?? {};
  const findOrder = async () => {
    let row = null;
    if (obj.metadata?.order_id) row = await env.DB.prepare("SELECT * FROM shipsite_orders WHERE id=?").bind(obj.metadata.order_id).first();
    if (!row && obj.client_reference_id) row = await env.DB.prepare("SELECT * FROM shipsite_orders WHERE id=?").bind(obj.client_reference_id).first();
    if (!row && obj.payment_intent) row = await env.DB.prepare("SELECT * FROM shipsite_orders WHERE stripe_payment_intent=?").bind(obj.payment_intent).first();
    if (!row && obj.subscription) row = await env.DB.prepare("SELECT * FROM shipsite_orders WHERE stripe_subscription_id=?").bind(obj.subscription).first();
    return row ?? null;
  };

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const order = await findOrder();
    // A signature proves the account only: the event must match this
    // project's saved checkout, or it is left ungranted.
    if (!order || order.status !== "pending") return { received: true };
    // A completed session can still be unpaid (async payment methods).
    if (obj.payment_status !== "paid") return { received: true, unpaid: true };
    if (!obj.metadata || obj.metadata.project !== env.SHIPSITE_PROJECT_ID || obj.metadata.order_id !== order.id || order.project !== env.SHIPSITE_PROJECT_ID) {
      return { received: true, mismatch: true };
    }
    // Stripe's session `mode` is subscription/payment, not the order's
    // live/test mode column — match on livemode only.
    if (typeof obj.livemode === "boolean" && obj.livemode !== (order.mode === "live")) {
      return { received: true, mismatch: true };
    }
    const paidAmount = typeof obj.amount_total === "number" ? obj.amount_total / 100 : null;
    if (paidAmount === null || (paidAmount !== order.amount_usd && paidAmount !== order.intro_usd)) {
      return { received: true, amount_mismatch: true };
    }
    try {
      await env.DB.prepare(
        "UPDATE shipsite_orders SET status='paid', stripe_payment_intent=?, stripe_subscription_id=?, stripe_customer_id=?, updated_ms=? WHERE id=? AND status!='paid'"
      )
        .bind(obj.payment_intent ?? null, obj.subscription ?? null, obj.customer ?? null, Date.now(), order.id)
        .run();
      const freshOrder = await env.DB.prepare("SELECT * FROM shipsite_orders WHERE id=?").bind(order.id).first();
      await grantOrder(env, freshOrder, passExpiry(freshOrder));
      await recordEvent(env, "purchase_completed", { order_id: order.id, tier: order.tier_id, amount_usd: paidAmount, provider: "stripe" });
      await markEvent(env, event.id, event.type, order.id);
    } catch {
      return { error: true };
    }
    return { received: true, granted: true };
  }

  const order = await findOrder();
  if (!order) return { received: true, ignored: true };
  if (event.type === "charge.refunded") {
    // Refunds dedupe by the refund object id, so a retry or a second event
    // about the same refund never revokes and reports twice.
    if (!(await markEvent(env, `refund:${obj.id}`, event.type, order.id))) return { received: true, duplicate_refund: true };
    if (order.status === "refunded") return { received: true };
  }
  try {
    if (event.type === "charge.refunded") {
      await env.DB.prepare("UPDATE shipsite_orders SET status='refunded', updated_ms=? WHERE id=? AND status!='refunded'")
        .bind(Date.now(), order.id)
        .run();
    }
    await revokeOrder(env, order);
    await recordEvent(env, event.type === "charge.refunded" ? "purchase_refunded" : "subscription_ended", {
      order_id: order.id, tier: order.tier_id, amount_usd: order.amount_usd, provider: "stripe",
    });
    await markEvent(env, event.id, event.type, order.id);
  } catch {
    return { error: true };
  }
  return { received: true, revoked: true };
}

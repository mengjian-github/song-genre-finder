// Song Genre Finder's own API routes, served by worker.mjs before the asset
// layer. The site launched free-first: analysis runs entirely in the
// visitor's browser, purchases are paused, and Google sign-in is not
// connected yet (no GOOGLE_CLIENT_ID on the Worker). These routes answer
// honestly about that state instead of pretending.
//
// Routes (from the plan's backend declaration):
//   POST /api/_site/contact      -> stores a message in D1
//   POST /api/_site/events       -> stores one kit event in D1
//   GET  /api/auth/config        -> sign-in readiness (false until connected)
//   GET  /api/auth/me            -> session state (signed out; no sessions yet)
//   POST /api/auth/logout        -> clears nothing (no sessions yet), answers ok
//   GET  /api/auth/google/start  -> 503 until GOOGLE_CLIENT_ID is on the Worker
//   GET  /api/auth/google/callback -> same
//   GET  /api/pay/status         -> keysBound / mode read from the environment
//   GET  /api/pay/plan           -> the plans and their limits from the pricing contract
//   GET  /api/pay/checkout       -> 503 sales_paused (purchases are paused)
//   GET  /api/pay/return         -> 503 sales_paused
//   GET  /api/pay/portal         -> 503 sales_paused
//   POST /api/pay/webhook        -> acknowledged, no side effects (no live sales)

import { fulfillStripeEvent } from "./payments.mjs";
import { verifyStripeSignature } from "../lib/stripe-signature.mjs";
import { readSession, revokeSession, clearSessionCookies } from "../lib/session.mjs";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const PLAN_TIERS = [
  { tier_id: "free", name: "Free", price_usd: 0, period: "month", songs_per_month: 5, files_per_run: 1, csv_export: false, purchasable: false },
  { tier_id: "pro", name: "Pro", price_usd: 9, intro_price_usd: 4.5, period: "month", songs_per_month: 150, files_per_run: 10, csv_export: true, purchasable: false },
  { tier_id: "studio", name: "Studio", price_usd: 20, intro_price_usd: 10, period: "month", songs_per_month: 600, files_per_run: 50, csv_export: true, seats: 3, purchasable: false },
  { tier_id: "pro-annual", name: "Pro yearly", price_usd: 90, period: "year", songs_per_month: 150, files_per_run: 10, csv_export: true, purchasable: false },
  { tier_id: "studio-annual", name: "Studio yearly", price_usd: 198, period: "year", songs_per_month: 600, files_per_run: 50, csv_export: true, seats: 3, purchasable: false },
  { tier_id: "pass-14", name: "14-Day Pass", price_usd: 7, period: "once", songs_per_pass: 60, pass_days: 14, files_per_run: 10, csv_export: true, purchasable: false },
  { tier_id: "pack-50", name: "50 Songs", price_usd: 10, period: "once", songs_per_pack: 50, files_per_run: 10, csv_export: true, purchasable: false },
];

function signKeysBound(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

function payKeysBound(env) {
  const key = env.SHIPSITE_ENVIRONMENT === "production" ? env.PAYMENT_SECRET_KEY : (env.PAYMENT_TEST_SECRET_KEY || env.PAYMENT_SECRET_KEY);
  return Boolean(key && String(key).startsWith("sk_"));
}

// Aggregated events carry no identifiers: an empty or absent sid stays null,
// and the props are stored without the kit's per-load attempt_id.
function sanitizeEvent(body) {
  if (!body || typeof body !== "object" || typeof body.name !== "string" || !body.name) return null;
  const props = body.props && typeof body.props === "object" ? { ...body.props } : {};
  delete props.attempt_id;
  return { name: body.name.slice(0, 200), path: typeof body.path === "string" ? body.path.slice(0, 300) : null, props };
}

async function handleContact(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_body" }, 400); }
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!message || message.length > 5000) return json({ ok: false, error: "message_required" }, 400);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: "email_required" }, 400);
  if (!env.DB) return json({ ok: false, error: "storage_unavailable" }, 503);
  await env.DB.prepare("INSERT INTO shipsite_contact_messages (path, payload) VALUES (?, ?)")
    .bind(String(body.path ?? "/contact/").slice(0, 300), JSON.stringify({ email: email.slice(0, 300), message }))
    .run();
  return json({ ok: true, stored: true });
}

async function handleEvents(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "invalid_body" }, 400); }
  const event = sanitizeEvent(body);
  if (!event) return json({ ok: false, error: "invalid_event" }, 400);
  if (!env.DB) return json({ ok: true, stored: false });
  const sid = typeof body.sid === "string" && body.sid ? body.sid.slice(0, 100) : null;
  await env.DB.prepare("INSERT INTO shipsite_events (sid, name, path, props) VALUES (?, ?, ?, ?)")
    .bind(sid, event.name, event.path, JSON.stringify(event.props))
    .run();
  return json({ ok: true, stored: true });
}

export async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;

  if (path === "/api/_site/contact") {
    if (method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    try { return await handleContact(request, env); }
    catch (error) { console.error("contact failed", error); return json({ ok: false, error: "storage_failed" }, 500); }
  }
  if (path === "/api/_site/events") {
    if (method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    try { return await handleEvents(request, env); }
    catch (error) { console.error("event failed", error); return json({ ok: true, stored: false }); }
  }

  if (path === "/api/auth/config") {
    return json({
      provider: "google",
      sign_in_ready: signKeysBound(env),
      reason: signKeysBound(env) ? null : "sign_in_not_connected",
      project: env.SHIPSITE_PROJECT_ID ?? null,
    });
  }
  // Session state from the shipsite_sessions row the platform auth module
  // writes (token_hash = SHA-256 hex of the shipsite_session cookie value).
  if (path === "/api/auth/me") {
    const session = await readSession(env, request);
    if (!session) return new Response(JSON.stringify({ signedIn: false }), { status: 401, headers: jsonHeaders() });
    const plan = await planForSession(env, session.id).catch(() => "free");
    const subscription = await hasActiveSubscription(env, session.id).catch(() => false);
    return json({
      signedIn: true,
      user: { email: session.email, name: session.name, picture: session.picture },
      plan,
      subscription,
    });
  }
  if (path === "/api/auth/logout") {
    await revokeSession(request, env).catch(() => false);
    const cookies = clearSessionCookies(env);
    const navigates = acceptsHtml(request);
    const res = navigates
      ? new Response(null, { status: 303, headers: { Location: "/" } })
      : json({ ok: true, signedIn: false });
    const headers = new Headers(res.headers);
    for (const c of cookies) headers.append("set-cookie", c);
    return new Response(res.body, { status: res.status, headers });
  }
  if (path === "/api/auth/google/start" || path === "/api/auth/google/callback") {
    return json({ ok: false, error: "sign_in_not_connected" }, 503);
  }

  if (path === "/api/pay/status") {
    return json({ keysBound: payKeysBound(env), mode: "setup", ready: false, sales_paused: true, project: env.SHIPSITE_PROJECT_ID ?? null, products: [] });
  }
  if (path === "/api/pay/plan") {
    return json({ sales_paused: true, monetization_model: "paid_product", plans: PLAN_TIERS, free: { songs_per_month: 5, files_per_run: 1, csv_export: false } });
  }
  if (path === "/api/pay/checkout" || path === "/api/pay/return" || path === "/api/pay/portal") {
    return json({ ok: false, error: "sales_paused", detail: "Purchases are paused; the free browser analysis needs no checkout." }, 503);
  }
  // Stripe webhook: verify the signature over the raw body with
  // STRIPE_WEBHOOK_SECRET, then hand the already-verified event to the
  // shared fulfillment (the same function the platform relay calls).
  if (path === "/api/pay/webhook") {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    const secret = typeof env.STRIPE_WEBHOOK_SECRET === "string" ? env.STRIPE_WEBHOOK_SECRET : "";
    const raw = await request.text();
    if (secret.length < 16) return json({ error: "webhook_secret_not_configured" }, 503);
    if (!await verifyStripeSignature(request.headers.get("stripe-signature"), raw, secret)) {
      return json({ error: "invalid_signature" }, 400);
    }
    let event;
    try { event = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }
    if (!event || typeof event !== "object" || Array.isArray(event)) return json({ error: "invalid_json" }, 400);
    try {
      await fulfillStripeEvent(event, env);
    } catch (error) {
      return json({ error: "fulfillment_failed", detail: String(error && error.message || error).slice(0, 200) }, 500);
    }
    return json({ received: true });
  }

  // Only /api/* routes reach the API; anything else falls through to the
  // asset layer (worker.mjs fetches the static export from env.ASSETS).
  if (!path.startsWith("/api/")) return null;
  return json({ ok: false, error: "not_found" }, 404);
}

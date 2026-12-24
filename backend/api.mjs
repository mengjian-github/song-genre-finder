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

import { PLAN_TIERS } from "./plans.mjs";
import { handleAuthMe, handleAuthLogout } from "./session.mjs";
import { fulfillStripeEvent, verifyStripeSignature } from "./fulfill.mjs";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });


// PLAN_TIERS now lives in backend/plans.mjs (the approved pricing contract).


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
  if (path === "/api/auth/me") {
    return handleAuthMe(request, env);
  }
  if (path === "/api/auth/logout") {
    return handleAuthLogout(request, env);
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
  if (path === "/api/pay/webhook") {
    if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    const secret = env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      // No signing secret bound yet: nothing verifiable can arrive, so this
      // acknowledges without side effects (sales are paused, no checkouts).
      return json({ ok: true, ignored: true });
    }
    const raw = await request.text();
    const valid = await verifyStripeSignature(request.headers.get("stripe-signature"), raw, secret);
    if (!valid) return json({ ok: false, error: "invalid_signature" }, 400);
    let event;
    try { event = JSON.parse(raw); } catch { return json({ ok: false, error: "invalid_payload" }, 400); }
    await fulfillStripeEvent(event, env);
    return json({ received: true });
  }

  // Only /api/* routes reach the API; anything else falls through to the
  // asset layer (worker.mjs fetches the static export from env.ASSETS).
  if (!path.startsWith("/api/")) return null;
  return json({ ok: false, error: "not_found" }, 404);
}

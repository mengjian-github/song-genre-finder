// Song Genre Finder's own API routes, served by worker.mjs before the asset
// layer. Analysis runs entirely in the visitor's browser; the pay routes are
// dispatched to backend/pay.mjs (Stripe hosted checkout, webhook fulfillment
// and entitlement use) — they turn on as soon as this environment's keys are
// bound in wrangler.toml.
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
//   GET  /api/pay/checkout       -> Stripe checkout session (test keys on preview)
//   GET  /api/pay/return         -> verifies the original session and grants the order
//   GET  /api/pay/portal         -> Stripe billing portal
//   POST /api/pay/webhook        -> verified, idempotent grants and refunds

import {
  PLAN_TIERS,
  handlePayStatus,
  handlePayPlan,
  handlePayCheckout,
  handlePayReturn,
  handlePayPortal,
  handlePayWebhook,
} from "./pay.mjs";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

function authWantsJson(request) {
  const accept = request.headers.get("Accept") || "";
  return request.headers.get("X-Requested-With") === "fetch" ||
    (accept.includes("application/json") && !accept.includes("text/html")) ||
    request.headers.get("Sec-Fetch-Mode") === "cors";
}

function authNotConfigured(request) {
  const origin = new URL(request.url).origin;
  if (authWantsJson(request)) return json({ ok: false, error: "google_auth_not_configured" }, 409);
  return new Response(null, {
    status: 302,
    headers: { Location: `${origin}/?sign_in=google_auth_not_configured`, "Cache-Control": "no-store" },
  });
}

// Aggregated events carry no identifiers: an empty or absent sid stays null,
// and the props are stored without the kit's per-load attempt_id.
// trial_task is server-only settlement (backend/trial-task.mjs): a browser
// cannot post it, under any props, sid or replay.
function sanitizeEvent(body) {
  if (!body || typeof body !== "object" || typeof body.name !== "string" || !body.name) return null;
  if (body.name === "trial_task") return null;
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
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 300) : "";
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare("INSERT INTO shipsite_contact_messages (id, path, payload) VALUES (?, ?, ?)")
    .bind(`msg_${hex}`, String(body.path ?? "/contact/").slice(0, 300), JSON.stringify({ name, email: email.slice(0, 300), message }))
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
    // Reached only when the unified bridge module returned null (no broker pair bound).
    return json({ provider: "google", sign_in_ready: false, reason: "google_auth_not_configured", project: env.SHIPSITE_PROJECT_ID ?? null });
  }
  if (path === "/api/auth/me") {
    return json({ signed_in: false, plan: null, reason: "google_auth_not_configured" });
  }
  if (path === "/api/auth/logout") {
    return json({ ok: true, signed_in: false });
  }
  if (path === "/api/auth/google/start" || path === "/api/auth/google/callback") {
    return authNotConfigured(request);
  }

  if (path === "/api/pay/status") return handlePayStatus(request, env);
  if (path === "/api/pay/plan") return handlePayPlan(request, env);
  if (path === "/api/pay/checkout") {
    try { return await handlePayCheckout(request, env); }
    catch (error) { console.error("checkout failed", error); return json({ ok: false, error: "checkout_failed" }, 500); }
  }
  if (path === "/api/pay/return") {
    try { return await handlePayReturn(request, env); }
    catch (error) { console.error("pay return failed", error); return json({ ok: false, error: "return_failed" }, 500); }
  }
  if (path === "/api/pay/portal") {
    try { return await handlePayPortal(request, env); }
    catch (error) { console.error("portal failed", error); return json({ ok: false, error: "portal_failed" }, 500); }
  }
  if (path === "/api/pay/webhook") {
    try { return await handlePayWebhook(request, env); }
    catch (error) { console.error("webhook failed", error); return json({ ok: false, error: "webhook_failed" }, 500); }
  }

  // Only /api/* routes reach the API; anything else falls through to the
  // asset layer (worker.mjs fetches the static export from env.ASSETS).
  if (!path.startsWith("/api/")) return null;
  return json({ ok: false, error: "not_found" }, 404);
}

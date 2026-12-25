// Song Genre Finder's own API routes, served by worker.mjs before the asset
// layer. The site launched free-first: analysis runs entirely in the
// visitor's browser, purchases are paused, and Google sign-in is not
// connected yet (no GOOGLE_CLIENT_ID on the Worker). These routes answer
// honestly about that state instead of pretending.
//
// Routes (from the plan's backend declaration):
//   POST /api/_site/contact      -> stores a message in D1
//   POST /api/_site/events       -> stores one kit event in D1
// GET  /api/auth/config        -> sign-in readiness (false until connected)
//   GET  /api/auth/me            -> session state from shipsite_sessions (auth module's table)
//   POST /api/auth/logout        -> deletes the session row, clears the cookies
//   GET  /api/auth/google/start  -> sign-in unavailable until the platform binds the bridge
//   GET  /api/auth/google/callback -> same (handleShipsiteAuth serves them once bound)
//   GET  /api/pay/status         -> keysBound / mode read from the environment
//   GET  /api/pay/plan           -> the plans and their limits from the pricing contract
//   GET  /api/pay/checkout       -> 503 sales_paused (purchases are paused)
//   GET  /api/pay/return         -> 503 sales_paused
//   GET  /api/pay/portal         -> 503 sales_paused
//   POST /api/pay/webhook        -> verifies STRIPE_WEBHOOK_SECRET, then fulfils

import { fulfillStripeEvent } from "./payments.mjs";
import { verifyStripeEvent } from "./stripe.mjs";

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
  return Boolean(chargedSecretKey(env));
}

// The Stripe secret key the checkout in this environment charges with:
// production always the live keys, preview the test keys when they exist.
function chargedSecretKey(env) {
  const key = env.SHIPSITE_ENVIRONMENT === "production" ? env.PAYMENT_SECRET_KEY : (env.PAYMENT_TEST_SECRET_KEY || env.PAYMENT_SECRET_KEY);
  return key && String(key).startsWith("sk_") ? String(key) : null;
}

// --- shipsite_sessions (the table lib/shipsite-auth.mjs writes) ---

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cookieValue(request, name) {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return part.slice(eq + 1).trim(); }
    }
  }
  return null;
}

// token_hash is the SHA-256 hex of the shipsite_session cookie token; only an
// unexpired row counts as a session.
async function readSession(env, request) {
  if (!env.DB) return null;
  const token = cookieValue(request, "shipsite_session");
  if (!token) return null;
  const row = await env.DB.prepare("SELECT * FROM shipsite_sessions WHERE token_hash = ? LIMIT 1")
    .bind(await sha256Hex(token)).first();
  if (!row) return null;
  if (!row.expires_at || new Date(row.expires_at).getTime() <= Date.now()) return null;
  return row;
}

function wantsBrowserNavigation(request) {
  const mode = request.headers.get("Sec-Fetch-Mode");
  if (mode) return mode === "navigate";
  return (request.headers.get("Accept") || "").includes("text/html");
}

const CLEARED_SESSION_COOKIES = [
  "shipsite_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
  "shipsite_session_hint=; Path=/; Max-Age=0; SameSite=Lax",
];

function responseWithClearedCookies(data, status) {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  for (const cookie of CLEARED_SESSION_COOKIES) headers.append("Set-Cookie", cookie);
  return new Response(JSON.stringify(data), { status, headers });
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
    try {
      const session = await readSession(env, request);
      if (!session) return json({ signedIn: false }, 401);
      let plan = "free";
      let subscription = false;
      if (env.DB && session.user_sub) {
        try {
          const entitlement = await env.DB.prepare(
            "SELECT tier_id, provider_subscription_id FROM site_entitlements WHERE buyer_sub = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY granted_at DESC LIMIT 1"
          ).bind(session.user_sub, new Date().toISOString()).first();
          if (entitlement) {
            plan = entitlement.tier_id || "free";
            subscription = Boolean(entitlement.provider_subscription_id);
          }
        } catch { /* Payment tables not created yet: account is on the free plan. */ }
      }
      let name = session.user_name ?? session.name ?? null;
      let picture = session.picture ?? session.user_picture ?? null;
      if ((!name || !picture) && session.user_sub) {
        try {
          const identity = await env.DB.prepare("SELECT name, picture FROM shipsite_auth_identities WHERE user_sub = ? LIMIT 1").bind(session.user_sub).first();
          if (identity) { name = name || identity.name || null; picture = picture || identity.picture || null; }
        } catch { /* identity table optional */ }
      }
      return json({
        signedIn: true,
        user: { email: session.user_email ?? null, name, picture },
        plan,
        subscription,
      });
    } catch (error) {
      console.error("auth/me failed", error);
      return json({ signedIn: false }, 401);
    }
  }
  if (path === "/api/auth/logout") {
    try {
      const token = cookieValue(request, "shipsite_session");
      if (token && env.DB) {
        await env.DB.prepare("DELETE FROM shipsite_sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
      }
    } catch (error) {
      console.error("logout failed", error);
    }
    if (wantsBrowserNavigation(request)) {
      const headers = new Headers({ Location: "/", "Cache-Control": "no-store" });
      for (const cookie of CLEARED_SESSION_COOKIES) headers.append("Set-Cookie", cookie);
      return new Response(null, { status: 303, headers });
    }
    return responseWithClearedCookies({ ok: true, signedIn: false }, 200);
  }
  if (path === "/api/auth/google/start" || path === "/api/auth/google/callback") {
    // handleShipsiteAuth (mounted first in worker.mjs) serves these when the
    // platform's bridge is bound. Without a configured provider sign-in is
    // unavailable on this site — shown, never a dead link, and never a
    // fallback direct OAuth flow.
    if (wantsBrowserNavigation(request)) return Response.redirect(new URL("/?sign-in=unavailable", request.url).toString(), 303);
    return json({ ok: false, error: "sign_in_not_connected" }, 409);
  }

  if (path === "/api/pay/status") {
    const key = chargedSecretKey(env);
    return json({ keysBound: Boolean(key), mode: key ? (key.startsWith("sk_live_") || key.startsWith("rk_live_") ? "live" : "test") : "setup", ready: false, sales_paused: true, project: env.SHIPSITE_PROJECT_ID ?? null, products: [] });
  }
  if (path === "/api/pay/plan") {
    return json({ sales_paused: true, monetization_model: "paid_product", plans: PLAN_TIERS, free: { songs_per_month: 5, files_per_run: 1, csv_export: false } });
  }
  if (path === "/api/pay/checkout" || path === "/api/pay/return" || path === "/api/pay/portal") {
    return json({ ok: false, error: "sales_paused", detail: "Purchases are paused; the free browser analysis needs no checkout." }, 503);
  }
  if (path === "/api/pay/webhook") {
    // /api/pay/relay is served above by handleShipsiteRelay, which verifies
    // the relay envelope and calls the same fulfillStripeEvent. This direct
    // endpoint verifies STRIPE_WEBHOOK_SECRET, then fulfils the verified
    // event. Dedupe (by Stripe event id and by order/entitlement effect)
    // lives inside fulfillStripeEvent.
    if (method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    if (!env.STRIPE_WEBHOOK_SECRET) return json({ ok: false, error: "webhook_not_configured" }, 503);
    const payload = await request.text();
    let event;
    try {
      event = await verifyStripeEvent(payload, request.headers.get("Stripe-Signature"), env.STRIPE_WEBHOOK_SECRET);
    } catch (error) {
      console.error("webhook verification failed", error);
      return json({ ok: false, error: "invalid_signature" }, 400);
    }
    if (!event) return json({ ok: false, error: "invalid_signature" }, 400);
    try {
      return json(await fulfillStripeEvent(event, env));
    } catch (error) {
      console.error("webhook fulfillment failed", error);
      return json({ ok: false, error: "fulfillment_failed" }, 500);
    }
  }

  // Only /api/* routes reach the API; anything else falls through to the
  // asset layer (worker.mjs fetches the static export from env.ASSETS).
  if (!path.startsWith("/api/")) return null;
  return json({ ok: false, error: "not_found" }, 404);
}

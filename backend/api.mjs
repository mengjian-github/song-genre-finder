// Song Genre Finder's own API routes, served by worker.mjs after the
// platform mounts (handleShipsiteAuth, handleShipsiteRelay) and before the
// asset layer. The site launched free-first: analysis runs entirely in the
// visitor's browser, purchases are paused, and Google sign-in is not
// connected yet (no GOOGLE_CLIENT_ID on the Worker). These routes answer
// honestly about that state instead of pretending.
//
// Routes (from the plan's backend declaration):
//   POST /api/_site/contact      -> stores a message in D1
//   POST /api/_site/events       -> stores one kit event in D1
//   GET  /api/auth/config        -> sign-in readiness (false until connected)
//   GET  /api/auth/me            -> session state from shipsite_sessions (401 when none)
//   POST /api/auth/logout        -> revokes the session row, clears cookies, 303 to / for browsers
//   GET  /api/auth/google/start  -> 503 until GOOGLE_CLIENT_ID is on the Worker
//   GET  /api/auth/google/callback -> same
//   GET  /api/pay/status         -> keysBound / mode read from the environment
//   GET  /api/pay/plan           -> the plans and their limits from the pricing contract
//   GET  /api/pay/checkout       -> 503 sales_paused (purchases are paused)
//   GET  /api/pay/return         -> 503 sales_paused
//   GET  /api/pay/portal         -> 503 sales_paused
//   POST /api/pay/webhook        -> verifies STRIPE_WEBHOOK_SECRET, then fulfillStripeEvent
//   POST /api/pay/relay          -> verified by handleShipsiteRelay, then fulfillStripeEvent

import { fulfillStripeEvent } from "./stripe-fulfill.mjs";

const SESSION_COOKIE = "shipsite_session";
const SESSION_HINT_COOKIE = "shipsite_session_hint";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const cookiesOf = (request) => {
  const jar = new Map();
  for (const part of String(request.headers.get("cookie") || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (name && !jar.has(name)) jar.set(name, part.slice(index + 1).trim());
  }
  return jar;
};

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// One session row per shipsite_session token, read by hash. An unexpired row
// is the session; anything else is signed out.
async function sessionRowOf(request, env) {
  if (!env.DB) return null;
  const token = cookiesOf(request).get(SESSION_COOKIE);
  if (!token) return null;
  let hash;
  try { hash = await sha256Hex(token); } catch { return null; }
  try {
    const row = await env.DB.prepare("SELECT * FROM shipsite_sessions WHERE token_hash=?").bind(hash).first();
    if (!row) return null;
    const expiresMs = Date.parse(String(row.expires_at || ""));
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) return null;
    return row;
  } catch (error) {
    // The auth module creates this table itself (CREATE IF NOT EXISTS) when
    // broker secrets are bound; until then a missing table means no sessions.
    console.warn("shipsite_sessions unavailable", error);
    return null;
  }
}

// The plan tier a signed-in buyer currently holds, from this site's own
// entitlement table (free-first: nothing paid is granted while sales are off).
async function planOf(row, env) {
  if (!row?.user_sub || !env.DB) return { plan: "free", subscription: false };
  try {
    const entitlement = await env.DB.prepare("SELECT * FROM shipsite_entitlements WHERE user_sub=?").bind(row.user_sub).first();
    if (!entitlement) return { plan: "free", subscription: false };
    const expires = entitlement.entitlement_expires_at ? Date.parse(String(entitlement.entitlement_expires_at)) : Infinity;
    if (Number.isFinite(expires) && expires <= Date.now()) return { plan: "free", subscription: false };
    const period = String(entitlement.period || "");
    return { plan: String(entitlement.tier_id || "free"), subscription: period === "month" || period === "year" };
  } catch {
    return { plan: "free", subscription: false };
  }
}

function clearSessionCookies(response) {
  const secure = "; Secure";
  const common = "; Path=/; HttpOnly; SameSite=Lax";
  response.headers.append("Set-Cookie", `${SESSION_COOKIE}=; Max-Age=0${common}${secure}`);
  response.headers.append("Set-Cookie", `${SESSION_HINT_COOKIE}=; Max-Age=0${common}${secure}`);
  return response;
}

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
  if (path === "/api/auth/me") {
    if (method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
    const row = await sessionRowOf(request, env);
    if (!row) return json({ signedIn: false }, 401);
    const { plan, subscription } = await planOf(row, env);
    const name = String(row.user_name || row.user_sub || "").trim();
    return json({
      signedIn: true,
      user: {
        email: row.user_email ?? null,
        name: name || null,
        picture: row.user_picture ?? null,
      },
      plan,
      subscription,
    });
  }
  if (path === "/api/auth/logout") {
    if (method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    const token = cookiesOf(request).get(SESSION_COOKIE);
    if (token && env.DB) {
      try {
        const hash = await sha256Hex(token);
        // Delete or revoke the row; both keep any pre-existing session honest.
        await env.DB.prepare("DELETE FROM shipsite_sessions WHERE token_hash=?").bind(hash).run()
          .catch(async (error) => {
            if (!/no such table/i.test(String(error?.message || error))) throw error;
            await env.DB.prepare("UPDATE shipsite_sessions SET expires_at=? WHERE token_hash=?")
              .bind(new Date(0).toISOString(), hash).run();
          });
      } catch (error) {
        console.warn("logout revoke failed", error);
      }
    }
    const wantsRedirect = String(request.headers.get("accept") || "").includes("text/html");
    if (wantsRedirect) {
      const response = new Response(null, { status: 303, headers: { Location: "/", "Cache-Control": "no-store" } });
      return clearSessionCookies(response);
    }
    return clearSessionCookies(json({ ok: true, signedIn: false }));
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
    // The relay mount (handleShipsiteRelay) is tried first in worker.mjs; a
    // direct Stripe webhook is verified here against STRIPE_WEBHOOK_SECRET
    // over the raw body, then fulfilled by the same fulfillStripeEvent the
    // relay uses. With no secret bound (free-first, no live sales) or no
    // matching saved checkout, unrelated notifications are acknowledged
    // without side effects.
    const secret = typeof env.STRIPE_WEBHOOK_SECRET === "string" ? env.STRIPE_WEBHOOK_SECRET : "";
    if (secret.length < 16) {
      return json({ ok: true, ignored: true, reason: "webhook_secret_not_configured" });
    }
    const raw = await request.text();
    const valid = await verifyStripeSignature(request.headers.get("stripe-signature"), raw, secret);
    if (!valid) return json({ ok: false, error: "invalid_signature" }, 400);
    let event;
    try { event = JSON.parse(raw); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
    if (!event || typeof event !== "object" || Array.isArray(event)) return json({ ok: false, error: "invalid_json" }, 400);
    try {
      const outcome = await fulfillStripeEvent(event, env);
      return json({ ok: true, ...outcome });
    } catch (error) {
      console.error("stripe webhook fulfillment failed", error);
      return json({ ok: false, error: "fulfillment_failed" }, 500);
    }
  }

  // Only /api/* routes reach the API; anything else falls through to the
  // asset layer (worker.mjs fetches the static export from env.ASSETS).
  if (!path.startsWith("/api/")) return null;
  return json({ ok: false, error: "not_found" }, 404);
}

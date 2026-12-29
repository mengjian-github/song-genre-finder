// Platform-owned Stripe relay receiver (`/api/pay/relay`).
// Rewritten from the template bundle on every build; never edit in a site.
//
// The module owns ONLY signature verification, timestamp/replay checks,
// inert signed probes (project + host match and negative checks), per-site
// project-tag cross-check and post-success event dedupe recording. Business
// fulfillment (order/buyer/plan/price/currency/refund match and entitlement
// writes) stays in options.fulfill(event, env) shared with the site's direct
// /api/pay/webhook handler, which must itself dedupe by order/business effect.

const MAX_BODY_BYTES = 1024 * 1024;
const TOLERANCE_SEC = 300;
const encoder = new TextEncoder();
const readyDb = new WeakMap();

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

async function hmacKey(secret, usages) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usages);
}

function hexBytes(hex) {
  if (typeof hex !== "string" || !/^[a-f0-9]{64}$/i.test(hex) || hex.length % 2 !== 0) return null;
  return Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
}

export async function verifyRelaySignature(header, rawBody, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof header !== "string" || header.length > 1024 || typeof secret !== "string" || secret.length < 32) return false;
  const fields = header.split(",").map((part) => part.trim());
  const timestamps = fields.filter((part) => /^t=\d+$/.test(part)).map((part) => Number(part.slice(2)));
  if (timestamps.length !== 1 || !Number.isSafeInteger(timestamps[0]) || Math.abs(nowSec - timestamps[0]) > TOLERANCE_SEC) return false;
  const macKey = await hmacKey(secret, ["verify"]);
  const payload = encoder.encode(`${timestamps[0]}.${rawBody}`);
  const signatures = fields.filter((part) => /^v1=[a-f0-9]{64}$/i.test(part)).slice(0, 8).map((part) => hexBytes(part.slice(3))).filter(Boolean);
  if (!signatures.length) return false;
  let matched = 0;
  for (const bytes of signatures) {
    if (await crypto.subtle.verify("HMAC", macKey, bytes, payload)) matched += 1;
  }
  return matched > 0;
}

async function ensureTable(db) {
  if (!db) throw new Error("relay_db_missing");
  let pending = readyDb.get(db);
  if (!pending) {
    pending = db.prepare(`CREATE TABLE IF NOT EXISTS shipsite_relay_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      processed_at_ms INTEGER NOT NULL
    )`).run().catch((error) => { readyDb.delete(db); throw error; });
    readyDb.set(db, pending);
  }
  return pending;
}

function validHost(value) {
  return typeof value === "string" && value.length >= 3 && value.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(value);
}

// Stripe can finish Checkout before an asynchronous payment clears.
// Only inspect signed, site-scoped events. Never promote an unsettled
// snapshot to paid or consume the later successful receipt. A zero-due
// subscription continues to the site's own free-period policy unchanged.
function checkoutDisposition(event) {
  const delayed = event.type === "checkout.session.async_payment_succeeded";
  if (!delayed && event.type !== "checkout.session.completed") return "pass";
  const session = event.data?.object;
  if (!session || typeof session.id !== "string" || !session.id ||
      (session.object !== undefined && session.object !== "checkout.session") ||
      (session.livemode !== undefined && session.livemode !== event.livemode) ||
      (session.status !== undefined && session.status !== "complete")) return "invalid";
  if (session.payment_status === "paid") return "pass";
  if (delayed) return "invalid";
  if (session.payment_status === "unpaid") return "pending";
  if (session.payment_status === "no_payment_required" && session.amount_total === 0 &&
      session.mode === "subscription" && session.subscription) return "pass";
  return "invalid";
}

// A handler may acknowledge parsing the notification yet return the site's
// refusal alongside it. Never persist a receipt for that failed attempt.
// Older handlers also use named states (e.g. "active" and "duplicate").
function rejectedReceipt(outcome) {
  if (!outcome || typeof outcome !== "object") return false;
  if (outcome.ok === false || outcome.accepted === false) return true;
  const status = outcome.status;
  if (typeof status === "number") return !Number.isInteger(status) || status < 200 || status >= 300;
  if (typeof status !== "string") return false;
  const state = status.trim();
  if (/^\d+$/.test(state)) return !/^2\d\d$/.test(state);
  return /^(?:rejected|failed|denied|error)$/i.test(state);
}

export async function handleShipsiteRelay(request, env, options = {}) {
  let pathname = "/";
  let requestHost = "";
  try {
    const url = new URL(request.url);
    pathname = url.pathname.replace(/\/+$/, "") || "/";
    requestHost = url.hostname.toLowerCase();
  } catch { return null; }
  if (pathname !== "/api/pay/relay") return null;
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });

  const secret = typeof env?.OWNER_RELAY_SECRET === "string" ? env.OWNER_RELAY_SECRET : "";
  if (secret.length < 32) return json({ error: "relay_secret_not_configured" }, 503);
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return json({ error: "payload_too_large" }, 413);

  const raw = await request.text();
  if (encoder.encode(raw).length > MAX_BODY_BYTES) return json({ error: "payload_too_large" }, 413);
  if (!await verifyRelaySignature(request.headers.get("stripe-signature"), raw, secret)) {
    return json({ error: "invalid_signature" }, 401);
  }

  let event;
  try { event = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }
  if (!event || typeof event !== "object" || Array.isArray(event)) return json({ error: "invalid_json" }, 400);

  const projectId = options.projectId || env.SHIPSITE_PROJECT_ID || "";
  const host = String(options.host || requestHost).toLowerCase();
  if (!projectId || !validHost(host)) return json({ error: "relay_project_unconfigured" }, 503);

  if (event.type === "shipsite.relay.probe") {
    if (event.project !== projectId || event.host !== host) return json({ error: "probe_mismatch" }, 403);
    // Old probes check signature and routing only. Enrollment additionally
    // checks the exact mount without invoking it or touching the database.
    if (event.requireFulfillment === true && typeof options.fulfill !== "function") {
      return json({ error: "relay_fulfillment_unconfigured" }, 503, {
        "X-Shipsite-Relay-Host": host, "X-Shipsite-Relay-Fulfillment": "missing",
      });
    }
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store", "X-Shipsite-Relay-Host": host },
    });
  }

  if (options.allowTestMode !== true && event.livemode !== true) return json({ error: "livemode_required" }, 400);
  if (typeof event.id !== "string" || !/^evt_[A-Za-z0-9]+$/.test(event.id)) return json({ error: "event_id_invalid" }, 400);
  const object = event.data?.object;
  const tagged = object?.metadata?.shipsite_project_id;
  if (tagged != null && tagged !== "" && String(tagged) !== projectId) return json({ error: "project_mismatch" }, 403);

  const disposition = checkoutDisposition(event);
  if (disposition === "invalid") return json({ error: "payment_status_unconfirmed" }, 400);
  if (disposition === "pending") return json({ received: true, pending: true });

  if (typeof options.fulfill !== "function") return json({ error: "relay_fulfillment_unconfigured" }, 503);
  if (!env.DB) return json({ error: "relay_db_missing" }, 503);
  try {
    await ensureTable(env.DB);
  } catch {
    return json({ error: "relay_dedupe_unavailable" }, 503);
  }

  try {
    const seen = await env.DB.prepare("SELECT event_id FROM shipsite_relay_events WHERE event_id=?").bind(event.id).first();
    if (seen) return json({ received: true, duplicate: true }, 200);
  } catch {
    return json({ error: "relay_dedupe_unavailable" }, 503);
  }

  let outcome;
  try {
    outcome = await options.fulfill(event, env);
  } catch {
    return json({ error: "fulfillment_exception" }, 503);
  }
  const ok = outcome === true ||
    (outcome && typeof outcome === "object" && typeof outcome.received === "boolean" && outcome.received === true && !outcome.error) ||
    (typeof Response !== "undefined" && outcome instanceof Response && outcome.status >= 200 && outcome.status < 300);
  if (!ok) return json({ error: "fulfillment_unconfirmed" }, 503);
  if (rejectedReceipt(outcome)) return json({ error: "fulfillment_unconfirmed" }, 503);

  try {
    await env.DB.prepare("INSERT OR IGNORE INTO shipsite_relay_events (event_id,event_type,processed_at_ms) VALUES (?,?,?)")
      .bind(event.id, String(event.type || "").slice(0, 120), Date.now()).run();
  } catch {
    return json({ error: "relay_receipt_unpersisted" }, 503);
  }
  return json({ received: true }, 200, { "X-Shipsite-Relay-Host": host });
}

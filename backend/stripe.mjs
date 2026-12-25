// Minimal Stripe primitives for this site's own Worker: webhook signature
// verification, key selection and the Stripe REST helper used by fulfillment.

export const STRIPE_API_VERSION = "2024-06-20";

export function isLiveKey(key) {
  return typeof key === "string" && (key.startsWith("sk_live_") || key.startsWith("rk_live_"));
}

export const PAYMENT_PROVIDER_MODE = {
  // Production fulfillment accepts only live events; preview accepts test
  // events (and live events only when live keys are the ones in use).
  matchesEvent(env, livemode) {
    const secret = env.SHIPSITE_ENVIRONMENT === "production"
      ? env.PAYMENT_SECRET_KEY
      : (env.PAYMENT_TEST_SECRET_KEY || env.PAYMENT_SECRET_KEY || "");
    if (secret && isLiveKey(secret)) return livemode === true;
    return livemode === false;
  },
};

export function toUsdCents(amount, currency) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  if (currency && String(currency).toLowerCase() !== "usd") return null;
  return Math.round(amount);
}

export function stripeError(body, status) {
  const msg = body && body.error && body.error.message ? body.error.message : ("stripe_http_" + status);
  return new Error(msg);
}

export async function stripeFetch(env, path, init = {}, idempotencyKey = null) {
  const key = env.SHIPSITE_ENVIRONMENT === "production"
    ? env.PAYMENT_SECRET_KEY
    : (env.PAYMENT_TEST_SECRET_KEY || env.PAYMENT_SECRET_KEY);
  if (!key) throw new Error("stripe_key_missing");
  const headers = new Headers(init.headers || {});
  headers.set("Authorization", "Bearer " + key);
  headers.set("Stripe-Version", STRIPE_API_VERSION);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/x-www-form-urlencoded");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
  return fetch("https://api.stripe.com" + path, { ...init, method: init.method || "POST", headers });
}

export function getStripe(env) {
  const key = env.SHIPSITE_ENVIRONMENT === "production"
    ? env.PAYMENT_SECRET_KEY
    : (env.PAYMENT_TEST_SECRET_KEY || env.PAYMENT_SECRET_KEY);
  if (!key) throw new Error("stripe_key_missing");
  return {
    request: async (method, path, params) => {
      const res = await stripeFetch(env, path, {
        method,
        body: params ? new URLSearchParams(params).toString() : undefined,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw stripeError(body, res.status);
      return body;
    },
  };
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Verify a Stripe-Signature header (t=...,v1=...) over an already-read raw body; returns the parsed event or null. */
export async function verifyStripeEvent(payload, header, secret) {
  if (!secret || typeof secret !== "string" || typeof payload !== "string" || !header) return null;
  let timestamp = null;
  const signatures = [];
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") timestamp = v;
    else if (k === "v1") signatures.push(v);
  }
  if (!timestamp || !signatures.length) return null;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return null;
  const expected = await hmacSha256Hex(secret, timestamp + "." + payload);
  if (!signatures.some((sig) => timingSafeEqualHex(expected, sig))) return null;
  try { return JSON.parse(payload); } catch { return null; }
}

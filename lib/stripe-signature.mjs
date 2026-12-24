// Stripe's `t=...,v1=...` webhook signature over `${timestamp}.${rawBody}`
// (https://docs.stripe.com/webhooks#verify-event-payloads). The site's own
// POST /api/pay/webhook verifies STRIPE_WEBHOOK_SECRET with this before the
// event reaches the shared fulfillment function; the platform relay
// (/api/pay/relay) verifies with its own OWNER_RELAY_SECRET instead.

const encoder = new TextEncoder();
const TOLERANCE_SEC = 300;

export async function verifyStripeSignature(header, rawBody, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof header !== "string" || !header || header.length > 1024) return false;
  if (typeof secret !== "string" || secret.length < 16) return false;
  if (typeof rawBody !== "string" || !rawBody) return false;
  const fields = header.split(",").map((part) => part.trim());
  const timestamps = fields.filter((part) => /^t=\d+$/.test(part)).map((part) => Number(part.slice(2)));
  if (timestamps.length !== 1 || !Number.isSafeInteger(timestamps[0])) return false;
  if (Math.abs(nowSec - timestamps[0]) > TOLERANCE_SEC) return false;
  const signatures = fields
    .filter((part) => /^v1=[a-f0-9]{64}$/i.test(part))
    .slice(0, 8)
    .map((part) => part.slice(3));
  if (!signatures.length) return false;
  const payload = encoder.encode(`${timestamps[0]}.${rawBody}`);
  const macKey = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const expected = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
  const expectedHex = Array.from(expected, (b) => b.toString(16).padStart(2, "0")).join("");
  // Constant-time compare over every declared signature (Stripe sends
  // several while a secret rotates).
  for (const candidate of signatures) {
    if (candidate.length === expectedHex.length) {
      let diff = 0;
      for (let i = 0; i < candidate.length; i += 1) diff |= candidate.charCodeAt(i) ^ expectedHex.charCodeAt(i);
      if (diff === 0) return true;
    }
  }
  return false;
}

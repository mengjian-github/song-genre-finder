// POST /api/pay/relay — the owner's payment relay proxy endpoint.
//
// A relay in front of Stripe delivers events to this Worker with a
// Stripe-Signature the relay signed with the owner's relay secret. This
// route verifies that signature over the exact raw body before it reads a
// single field of the payload, answers the relay's probe contract, and then
// hands verified events to the same validation the direct webhook uses:
// live mode, this project, a durable order, the purchaser, the plan, the
// currency and the amount.
//
// Fail closed: with no OWNER_RELAY_SECRET in the Worker's environment this
// route answers 503 and accepts nothing. A probe never mutates business
// data — it is answered from the payload alone.

import { handleRelay } from "./pay.mjs";

const MAX_BODY_BYTES = 256 * 1024;

export async function handlePayRelay(request, env) {
  if (request.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405, { Allow: "POST" });
  }

  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) return json({ ok: false, error: "body_too_large" }, 413);

  // The exact bytes the signature covers: never a re-serialised object.
  let rawBody;
  try {
    rawBody = Buffer.from(await request.arrayBuffer());
  } catch {
    return json({ ok: false, error: "unreadable_body" }, 400);
  }
  if (rawBody.length === 0) return json({ ok: false, error: "empty_body" }, 400);
  if (rawBody.length > MAX_BODY_BYTES) return json({ ok: false, error: "body_too_large" }, 413);

  const signatureHeader = request.headers.get("stripe-signature");
  const toleranceSeconds = Number(env.RELAY_SIGNATURE_TOLERANCE_SECONDS || 300);

  const answer = await handleRelay({
    env,
    signatureHeader,
    rawBody,
    toleranceSeconds,
  });

  return json(answer.body || { ok: true }, answer.status, answer.headers || {});
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

// Pure Stripe Checkout session mapping from the approved pricing contract.
// No network and no credentials are used here; createStripeCheckoutSession
// posts the built params through an injectable fetch (offline tests pass a
// mock provider). Sales remain gated by the caller (/api/pay/checkout).

export class CheckoutPlanError extends Error {
  constructor(code, detail = "") {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "CheckoutPlanError";
    this.code = code;
  }
}

// Approved pricing contract (also mirrored by .shipsite/plan/offline-checkout.json).
export const CHECKOUT_PLANS = Object.freeze({
  pro: { tierId: "pro", mode: "subscription", interval: "month", amountUsd: 900, currency: "usd" },
  "pro-annual": { tierId: "pro", mode: "subscription", interval: "year", amountUsd: 9000, currency: "usd" },
  studio: { tierId: "studio", mode: "subscription", interval: "month", amountUsd: 2000, currency: "usd" },
  "studio-annual": { tierId: "studio", mode: "subscription", interval: "year", amountUsd: 19800, currency: "usd" },
  "pass-14": { tierId: "pass-14", mode: "payment", interval: "none", amountUsd: 700, currency: "usd" },
  "pack-50": { tierId: "pack-50", mode: "payment", interval: "none", amountUsd: 1000, currency: "usd" },
});

function normalizeInterval(value) {
  if (value == null || value === "") return null;
  const v = String(value).toLowerCase();
  if (v === "once" || v === "one_time" || v === "one-time") return "none";
  return v;
}

export function buildStripeCheckoutSession(input = {}, options = {}) {
  const spec = CHECKOUT_PLANS[input.plan];
  if (!spec) throw new CheckoutPlanError("unknown_plan", String(input.plan));

  const requestedInterval = normalizeInterval(input.interval ?? input.period);
  if (requestedInterval !== null && requestedInterval !== spec.interval) {
    throw new CheckoutPlanError("wrong_interval", `${input.plan} requires ${spec.interval}`);
  }

  const projectId = options.projectId || "";
  if (!projectId) throw new CheckoutPlanError("project_unconfigured");
  const orderId = typeof input.orderId === "string" && input.orderId.trim() ? input.orderId.trim() : null;
  if (!orderId) throw new CheckoutPlanError("missing_order");

  let lineItem;
  if ("priceId" in input || input.usePriceId === true) {
    if (typeof input.priceId !== "string" || !input.priceId.trim()) {
      throw new CheckoutPlanError("missing_price", String(input.plan));
    }
    lineItem = { price: input.priceId.trim(), quantity: 1 };
  } else {
    if ("amountUsd" in input && (input.amountUsd === null || input.amountUsd === "" || Number.isNaN(Number(input.amountUsd)))) {
      throw new CheckoutPlanError("missing_price", String(input.plan));
    }
    const unitAmount = "amountUsd" in input ? Number(input.amountUsd) : spec.amountUsd;
    if (unitAmount !== spec.amountUsd) throw new CheckoutPlanError("wrong_amount", String(unitAmount));
    const priceData = {
      currency: spec.currency,
      unit_amount: unitAmount,
      product_data: { name: input.plan },
    };
    if (spec.mode === "subscription") priceData.recurring = { interval: spec.interval };
    lineItem = { price_data: priceData, quantity: 1 };
  }

  const metadata = {
    shipsite_project_id: String(projectId),
    shipsite_tier_id: input.plan,
    order_id: orderId,
  };
  if (input.buyerSub) metadata.buyer_sub = String(input.buyerSub);
  if (input.buyerEmail) metadata.buyer_email = String(input.buyerEmail);

  const params = {
    mode: spec.mode,
    line_items: [lineItem],
    metadata,
    success_url: input.successUrl || "",
    cancel_url: input.cancelUrl || "",
  };
  if (orderId) params.client_reference_id = orderId;
  if (input.customerEmail) params.customer_email = String(input.customerEmail);
  if (input.stripeCustomerId) params.customer = String(input.stripeCustomerId);
  if (spec.mode === "subscription") {
    params.subscription_data = { metadata: { ...metadata } };
  } else {
    params.payment_intent_data = { metadata: { ...metadata } };
  }
  return params;
}

function formEncode(value, prefix = "", out = []) {
  if (value == null) return out;
  if (Array.isArray(value)) {
    value.forEach((item, i) => formEncode(item, prefix ? `${prefix}[${i}]` : String(i), out));
  } else if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      formEncode(v, prefix ? `${prefix}[${k}]` : k, out);
    }
  } else {
    out.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
  }
  return out;
}

// Calls the Stripe Checkout Sessions API through the injected fetchImpl.
export async function createStripeCheckoutSession(input, env, { fetchImpl, projectId, apiKey } = {}) {
  const params = buildStripeCheckoutSession(input, {
    projectId: projectId || env?.SHIPSITE_PROJECT_ID || "",
  });
  const key = apiKey || env?.PAYMENT_TEST_SECRET_KEY || env?.STRIPE_SECRET_KEY || env?.PAYMENT_SECRET_KEY || env?.PAYMENT_PROVIDER_KEY || "";
  const doFetch = fetchImpl || globalThis.fetch;
  const res = await doFetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: formEncode(params).join("&"),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new CheckoutPlanError("provider_error", data?.error?.message || `HTTP ${res.status}`);
  return { session: data, params };
}

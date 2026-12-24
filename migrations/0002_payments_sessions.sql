-- Song Genre Finder: session, entitlement and payment-effect tables.
-- shipsite_sessions: standard rows written by lib/shipsite-auth.mjs
-- (id, token_hash = SHA-256 hex of the shipsite_session cookie token,
-- user_sub, user_email, expires_at as an ISO time). /api/auth/me and
-- /api/auth/logout read them; the auth module also creates this table
-- itself (CREATE IF NOT EXISTS), so rows made before this migration stay valid.
CREATE TABLE IF NOT EXISTS shipsite_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  user_sub TEXT NOT NULL,
  user_email TEXT,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shipsite_sessions_token ON shipsite_sessions (token_hash);
CREATE INDEX IF NOT EXISTS idx_shipsite_sessions_expires ON shipsite_sessions (expires_at);

-- shipsite_orders: one row per paid order (buyer, guest or signed-in),
-- written before redirect by checkout and kept current by fulfillment.
-- project_id is this site's SHIPSITE_PROJECT_ID; tier_id is the contract's
-- plan id; amount_usd_cents is the approved amount in cents.
CREATE TABLE IF NOT EXISTS shipsite_orders (
  order_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  buyer_user_sub TEXT,
  customer_id TEXT,
  session_id TEXT,
  payment_intent_id TEXT,
  invoice_id TEXT,
  subscription_id TEXT,
  tier_id TEXT NOT NULL,
  period TEXT NOT NULL,
  amount_usd_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'usd',
  livemode INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  buyer_email TEXT,
  refund_id TEXT,
  refunded_at TEXT,
  entitlement_expires_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_shipsite_orders_customer ON shipsite_orders (customer_id);
CREATE INDEX IF NOT EXISTS idx_shipsite_orders_subscription ON shipsite_orders (subscription_id);
CREATE INDEX IF NOT EXISTS idx_shipsite_orders_payment_intent ON shipsite_orders (payment_intent_id);
CREATE INDEX IF NOT EXISTS idx_shipsite_orders_buyer ON shipsite_orders (buyer_user_sub);

-- shipsite_entitlements: the buyer's current plan. entitlement_expires_at
-- is null for a subscription that runs until it is cancelled and an ISO
-- time for a pass/pack that ends on its own.
CREATE TABLE IF NOT EXISTS shipsite_entitlements (
  user_sub TEXT PRIMARY KEY,
  tier_id TEXT NOT NULL,
  period TEXT NOT NULL,
  source_order_id TEXT,
  entitlement_expires_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- shipsite_fulfillment_events: cross-path dedupe. One row per Stripe event
-- id actually applied, plus one per business effect (order_id + effect kind)
-- so /api/pay/webhook and /api/pay/relay each apply an effect at most once.
CREATE TABLE IF NOT EXISTS shipsite_fulfillment_events (
  dedupe_key TEXT PRIMARY KEY,
  event_id TEXT,
  event_type TEXT,
  processed_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shipsite_fulfillment_event ON shipsite_fulfillment_events (event_id);

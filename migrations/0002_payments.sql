-- Song Genre Finder: the payment and fulfillment tables fulfillStripeEvent
-- (backend/payments.mjs) writes. Preview and production each own their rows;
-- rows carry the site's own project id so events from another project are
-- rejected before any grant.
--
-- orders: one row per checkout this site created (or the relay recorded for
-- it). All provider ids stay on it so a later event matches by any of them.
CREATE TABLE IF NOT EXISTS shipsite_orders (
  order_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  tier_id TEXT NOT NULL,
  period TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  buyer_type TEXT,
  buyer_id TEXT,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  stripe_payment_intent_id TEXT,
  stripe_invoice_id TEXT,
  amount_usd REAL,
  currency TEXT,
  livemode INTEGER NOT NULL DEFAULT 0,
  checkout_session_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_shipsite_orders_session ON shipsite_orders (checkout_session_id);
CREATE INDEX IF NOT EXISTS idx_shipsite_orders_payment_intent ON shipsite_orders (stripe_payment_intent_id);
CREATE INDEX IF NOT EXISTS idx_shipsite_orders_customer ON shipsite_orders (stripe_customer_id);
CREATE INDEX IF NOT EXISTS idx_shipsite_orders_subscription ON shipsite_orders (stripe_subscription_id);

-- dedupe: every Stripe event id this site has already fulfilled, plus the
-- durable business-effect keys (order + effect), so a retry or a second
-- delivery channel (webhook vs relay) never double-grants.
CREATE TABLE IF NOT EXISTS shipsite_event_dedupe (
  key TEXT PRIMARY KEY,
  event_id TEXT,
  event_type TEXT,
  processed_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shipsite_event_dedupe_event ON shipsite_event_dedupe (event_id);

-- entitlements: what the buyer currently has, one row per order.
CREATE TABLE IF NOT EXISTS shipsite_entitlements (
  entitlement_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  tier_id TEXT NOT NULL,
  period TEXT NOT NULL,
  buyer_type TEXT,
  buyer_id TEXT,
  source TEXT NOT NULL DEFAULT 'stripe',
  stripe_event_id TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  quantity_used INTEGER NOT NULL DEFAULT 0,
  starts_at TEXT,
  ends_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (order_id)
);
CREATE INDEX IF NOT EXISTS idx_shipsite_entitlements_buyer ON shipsite_entitlements (buyer_type, buyer_id, active);

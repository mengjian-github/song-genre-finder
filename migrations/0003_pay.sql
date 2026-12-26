-- Selling goes live: orders, webhook dedupe and the entitlement rows the
-- platform's /api/auth/me already reads (shipsite_plans, keyed by session id).
CREATE TABLE IF NOT EXISTS shipsite_orders (
  id TEXT PRIMARY KEY,
  merchant_ref TEXT NOT NULL UNIQUE,
  project TEXT NOT NULL,
  mode TEXT NOT NULL,
  tier_id TEXT NOT NULL,
  period TEXT NOT NULL,
  amount_usd REAL NOT NULL,
  intro_usd REAL,
  currency TEXT NOT NULL DEFAULT 'usd',
  user_sub TEXT,
  client_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  stripe_session_id TEXT,
  stripe_payment_intent TEXT,
  stripe_subscription_id TEXT,
  stripe_customer_id TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orders_payment_intent ON shipsite_orders (stripe_payment_intent);
CREATE INDEX IF NOT EXISTS idx_orders_user ON shipsite_orders (user_sub);

CREATE TABLE IF NOT EXISTS shipsite_pay_events (
  event_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  order_id TEXT,
  processed_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS shipsite_plans (
  client_ref TEXT NOT NULL,
  tier TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  current_period_end INTEGER,
  order_id TEXT,
  user_sub TEXT,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (client_ref, tier)
);

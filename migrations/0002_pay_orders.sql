-- Durable payment orders, fulfilment events and entitlements.
--
-- An order is persisted before the buyer is ever redirected, so a webhook or
-- a relay event can only ever be matched against a row this site wrote: an
-- event that matches nothing here is acknowledged without side effects.
-- `owner_metadata_digest` is the sha256 of the order id the provider will
-- report back, which is what ties a Stripe event to this row without storing
-- the raw redirect parameter in more than one place.

CREATE TABLE IF NOT EXISTS pay_orders (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'stripe',
  provider_order_id TEXT,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  amount_usd REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'usd',
  order_mode TEXT NOT NULL DEFAULT 'payment',
  status TEXT NOT NULL DEFAULT 'pending',
  stripe_mode TEXT,
  price_id TEXT,
  customer_email TEXT,
  user_id TEXT,
  session_id TEXT,
  session_id_digest TEXT,
  order_id_digest TEXT,
  owner_metadata TEXT,
  owner_metadata_digest TEXT,
  stripe_mode_required TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  granted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pay_orders_provider_order ON pay_orders (provider_order_id);
CREATE INDEX IF NOT EXISTS idx_pay_orders_session ON pay_orders (session_id);
CREATE INDEX IF NOT EXISTS idx_pay_orders_project_status ON pay_orders (project_id, status);
CREATE INDEX IF NOT EXISTS idx_pay_orders_digest ON pay_orders (owner_metadata_digest);

-- Deduplicate provider events by (event id, kind): a replayed delivery is
-- acknowledged and never applied twice.
CREATE TABLE IF NOT EXISTS pay_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  provider_event_id TEXT,
  kind TEXT NOT NULL,
  first_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pay_events_provider ON pay_events (provider_event_id, kind);

-- One entitlement per fulfilled order. The unique index on order_id is what
-- makes "fulfil once" hold across the direct webhook and the relay path.
CREATE TABLE IF NOT EXISTS pay_entitlements (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  order_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  amount_usd REAL,
  granted_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  last_verified_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (order_id)
);

CREATE INDEX IF NOT EXISTS idx_pay_entitlements_user ON pay_entitlements (user_id, active);
CREATE INDEX IF NOT EXISTS idx_pay_entitlements_order ON pay_entitlements (order_id);

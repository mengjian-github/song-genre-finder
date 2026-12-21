-- Song Genre Finder: the site's own tables.
-- contact: messages sent from /contact/ (form POSTs to /api/_site/contact).
-- events:  the kit's aggregate task events (POST /api/_site/events).
CREATE TABLE IF NOT EXISTS shipsite_contact_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT,
  payload TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS shipsite_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sid TEXT,
  name TEXT NOT NULL,
  path TEXT,
  props TEXT,
  occurred_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_shipsite_events_time ON shipsite_events (occurred_at);

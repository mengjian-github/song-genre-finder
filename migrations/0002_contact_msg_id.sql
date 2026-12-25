-- The contact API stores the message id as "msg_" + 16 hex (TEXT).
-- 0001 created the table with an INTEGER AUTOINCREMENT id, which rejects
-- that TEXT id (SQLITE_MISMATCH). Both tables were empty, so recreate.
DROP TABLE IF EXISTS shipsite_contact_messages;
CREATE TABLE shipsite_contact_messages (
  id TEXT PRIMARY KEY,
  path TEXT,
  payload TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

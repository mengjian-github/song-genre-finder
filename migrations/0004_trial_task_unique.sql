-- trial_task settlement (backend/trial-task.mjs) stores its idempotency key
-- (evs_<hex>) in shipsite_events.sid, whose column is not unique, so plain
-- INSERT OR IGNORE would let a replayed settlement write a second row.
-- This partial unique index makes the settlement id genuinely idempotent
-- without touching any other event traffic.
CREATE UNIQUE INDEX IF NOT EXISTS idx_shipsite_events_trial_task
  ON shipsite_events (name, sid) WHERE name = 'trial_task';

// Server-only trial_task settlement for project prj_4aa0aa5a-eb2.
//
// A trial_task row is written to the existing shipsite_events table exactly
// once per logical job, at that job's final settlement, and only by the
// server: the aggregated events route (POST /api/_site/events) rejects any
// browser-posted event named "trial_task" (see backend/api.mjs), and nothing
// here is importable from client code.
//
// Every field comes from server evidence only — the entitlement actually
// reserved (plan or pack grants in shipsite_plans / shipsite_orders), the
// delivery actually produced, the cost actually charged. A value the server
// cannot prove stays null. Nothing is inferred from the lane, the pages'
// claims, a price or the viewer's current plan. Rows are only written while
// measurement under this policy is continuous and complete; covered_from
// stays null until that is true, so the row never over-claims coverage.

import { PLAN_TIERS } from "./pay.mjs";

const PROJECT_ID = "prj_4aa0aa5a-eb2";
const FREE_MONTHLY_LIMIT = PLAN_TIERS.find((t) => t.tier_id === "free")?.songs_per_month ?? 5;

// evs_ + first 16 lowercase hex of SHA-256 of the UTF-8 JSON array
// ["trial_task", projectId, stableJobId] — stable across retries, so
// INSERT OR IGNORE makes the settlement idempotent.
export async function trialTaskId(projectId, stableJobId) {
  const payload = JSON.stringify(["trial_task", projectId, stableJobId]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `evs_${hex.slice(0, 16)}`;
}

// All fields optional except outcome; anything the caller cannot prove from
// server evidence must be left undefined so it stores as null.
//   settled: { stableJobId, access, outcome, costMicros, allowanceHit }
//     access:        "free" | "paid" — from the entitlement actually reserved,
//                    packs included; never inferred.
//     outcome:       "ok" only when a usable delivery was produced; else "error".
//     costMicros:    actual total USD millionths, retries included.
//     allowanceHit:  true once per account reaching the free 30-day limit.
//   coveredFrom: ISO timestamp only when continuous complete measurement
//     under this policy covers the window; otherwise null.
export async function settleTrialTask(env, settled, coveredFrom = null) {
  if (!env.DB) return { stored: false, reason: "storage_unavailable" };
  const { stableJobId, access, outcome, costMicros, allowanceHit } = settled || {};
  if (typeof stableJobId !== "string" || !stableJobId) return { stored: false, reason: "no_job_id" };
  if (access !== "free" && access !== "paid") return { stored: false, reason: "access_unproven" };
  if (outcome !== "ok" && outcome !== "error") return { stored: false, reason: "outcome_unproven" };

  const props = {
    project_id: PROJECT_ID,
    stable_job_id: stableJobId,
    access,
    outcome,
    cost_micros: Number.isFinite(costMicros) ? costMicros : null,
    allowance: FREE_MONTHLY_LIMIT,
    hit: allowanceHit === true ? 1 : 0,
    covered_from: coveredFrom ?? null,
  };
  const id = await trialTaskId(PROJECT_ID, stableJobId);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO shipsite_events (sid, name, path, props) VALUES (?, 'trial_task', ?, ?)"
  )
    .bind(id, "/api/trial-task", JSON.stringify(props))
    .run();
  return { stored: true, id };
}

// Server evidence of a free-lane allowance hit: count this account's settled
// free trial_task rows in the trailing 30 days and compare with the limit.
// Returns true only once per account reaching it (the caller passes it as
// allowanceHit on the settlement that crosses the limit).
export async function freeAllowanceReached(env, clientRef) {
  if (!env.DB || !clientRef) return false;
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM shipsite_events
     WHERE name='trial_task' AND sid=?
       AND occurred_at >= datetime('now', '-30 days')`
  )
    .bind(clientRef)
    .first();
  return (row?.n ?? 0) >= FREE_MONTHLY_LIMIT;
}

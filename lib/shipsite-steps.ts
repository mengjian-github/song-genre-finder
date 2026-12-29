// The tool's steps from its state (platform-owned, part of the measurement kit: the builder rewrites this file on
// every build, so an edit here never ships). ToolFrame carries the tool's state as data-state; components/SiteEvents.tsx
// watches it and reports what this says, so task_start is sent when the visitor starts the tool, never on page load.

/** The states a tool is in, as the site passes them to ToolFrame's `state` (other words map onto them). */
export type ToolState = "idle" | "working" | "success" | "error";

const WORKING = new Set(["working", "running", "processing", "loading", "busy", "uploading"]);
const SUCCESS = new Set(["success", "result", "done", "complete", "completed", "ready"]);
const ERROR = new Set(["error", "failed", "failure"]);

/** A data-state value as one of the four. */
export function toolState(value: string | null | undefined): ToolState {
  const word = String(value ?? "").trim().toLowerCase();
  if (WORKING.has(word)) return "working";
  if (SUCCESS.has(word)) return "success";
  if (ERROR.has(word)) return "error";
  return "idle";
}

/** ToolFrame and the native tool roots the engineer builds. A bare output or a generic data-state is not a tool. */
export const TOOL_FRAME = ".ss-tool[data-state], [data-capability][data-operation][data-state], .capability[data-operation][data-state]";

/** What one tool frame has reported in this page load. */
export type ToolRun = { open: boolean; failed?: boolean };

/** A short code of the site's own for a failure (too_large, timeout …), else "unknown"; never the error's text. */
export function errorReason(value: string | null | undefined): string {
  const code = String(value ?? "").trim().toLowerCase();
  return /^[a-z][a-z0-9_]{1,39}$/.test(code) ? code : "unknown";
}

/**
 * The event a change of state reports, if any: task_start on the move into working (retry: true only after a recorded failure),
 * task_complete or task_error once when that run ends. A state that does not change, or an end with no start
 * (a result restored on load), reports nothing.
 */
export function toolStep(run: ToolRun, before: ToolState, after: ToolState, reason?: string | null): { name: "task_start" | "task_complete" | "task_error"; props: Record<string, string | boolean> } | null {
  if (before === after) return null;
  if (after === "working") {
    const retry = before === "error" && run.failed;
    run.open = true;
    run.failed = false;
    return { name: "task_start", props: retry ? { retry: true } : {} };
  }
  if (after === "idle") {
    run.open = false;
    run.failed = false;
  }
  if (!run.open || (after !== "success" && after !== "error")) return null;
  run.open = false;
  run.failed = after === "error";
  return after === "success" ? { name: "task_complete", props: {} } : { name: "task_error", props: { reason: errorReason(reason) } };
}

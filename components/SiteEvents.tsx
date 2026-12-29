"use client";
// The measurement kit's watcher (platform-owned: rewritten on every build, like lib/shipsite-events.ts). Header,
// Footer and ToolFrame mount it, so every page built on the kit reports without a line of the site's own; it renders
// nothing, and however many are mounted, one watches.
//   - page_view on every page and every client-side navigation;
//   - the tool's steps from ToolFrame or a native tool's state: task_start when it starts working, task_complete or task_error (its
//     data-error code) when that run ends; never on page load;
//   - export on a press of a[download] or anything marked data-shipsite-export;
//   - paywall_shown and cta_click from the selling funnel's marks (lib/shipsite-funnel.js), unless the site installed it.
import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { mayReport, pageView, track, trackFunnel, trackSeen } from "../lib/shipsite-events";
import { installShipsiteFunnel } from "../lib/shipsite-funnel";
import { TOOL_FRAME, toolState, toolStep, type ToolRun } from "../lib/shipsite-steps";

import { installFileChecks } from "../lib/shipsite-file-check";
import { serverFileTools } from "../lib/shipsite-measure-mode";

function watch(): void {
  const w = window as any;
  if (w.__shipsiteKit) return;
  w.__shipsiteKit = true;
  installFileChecks(serverFileTools);
  const retried = new Set<string>();
  function checkStyle(node: EventTarget | null, failed = false) {
    if (!(node instanceof HTMLLinkElement) || !node.relList.contains("stylesheet") || node.disabled ||
        !node.isConnected || !node.href || (node.media && !window.matchMedia(node.media).matches)) return;
    const url = new URL(node.href, location.href);
    if (url.origin !== location.origin || !/^\/(?:_next|__shipsite)\/static\/.+\.css$/.test(url.pathname) ||
        retried.has(url.href) || retried.size >= 8) return;
    // Chromium can attach an empty sheet even when the request failed before hydration.
    if (!failed && node.sheet) {
      try { if (node.sheet.cssRules.length) return; } catch { /* inspect timing below */ }
      const entry = performance.getEntriesByName(url.href).at(-1) as PerformanceResourceTiming | undefined;
      if (!entry || (entry.responseStatus > 0 && entry.responseStatus < 400) || entry.decodedBodySize > 0 && !entry.responseStatus) return;
    }
    retried.add(url.href);
    const retry = node.cloneNode(false) as HTMLLinkElement;
    // Keep the original link in place for React's resource bookkeeping.
    const report = mayReport();
    if (report) track("stylesheet_error", {}, { kit: true });
    retry.onload = () => {
      if (report && mayReport()) track("stylesheet_recovered", {}, { kit: true });
    };
    retry.onerror = () => retry.remove();
    node.after(retry);
  }
  document.addEventListener("error", event => checkStyle(event.target, true), true);
  const scan = () => document.querySelectorAll('link[rel="stylesheet"]').forEach(node => checkStyle(node));
  if (document.readyState === "complete") scan();
  else window.addEventListener("load", scan, { once: true });
  const runs = new WeakMap<Element, ToolRun>();
  // File selection can enter working while the tool decodes its input.
  // Wait for the outcome of this transition even on a slow device. A real
  // auto-run ending in result/success still gets the normal pair of steps.
  const sampling = new WeakSet<Element>();
  const selecting = new WeakMap<Element, number>();
  const preparing = new WeakMap<Element, { at: number; path: string }>();
  const example = "[data-audio-example], [data-shipsite-example], [data-product-demo='public-sample'], [data-shipsite-sample]";
  const rootOf = (e: Event) => e.target instanceof Element ? e.target.closest(TOOL_FRAME) : null;
  function selected(e: Event) {
    const root = rootOf(e);
    if (!root || (e.target instanceof Element && e.target.closest(example))) return;
    sampling.delete(root);
    selecting.set(root, mayReport() ? Date.now() : 0);
    if (mayReport()) trackSeen("file_selected");
  }
  document.addEventListener("change", e => {
    if (e.target instanceof HTMLInputElement && e.target.type === "file" && e.target.files?.length) selected(e);
  }, true);
  document.addEventListener("drop", e => { if (e.dataTransfer?.files.length) selected(e); }, true);
  function action(e: Event) {
    let root = rootOf(e);
    // Switching previews is local: leave any real run in the frame alone.
    // Only trying a sample in the editor changes the task's provenance.
    if (e.target instanceof Element && e.target.closest("[data-shipsite-results]")) {
      if (!e.target.closest("[data-shipsite-try]")) return;
      const frames = e.target.closest(".ss-hero")?.querySelectorAll(TOOL_FRAME);
      if (!root && frames?.length === 1) root = frames[0];
    }
    if (!root) return;
    selecting.delete(root);
    const button = e.target instanceof Element ? e.target.closest("button,[role=button]") : null;
    if (e.target instanceof Element && (e.target.closest(example) || /^try (?:a |the )?sample$/i.test(button?.textContent?.trim() ?? ""))) {
      sampling.add(root);
      runs.delete(root);
      preparing.delete(root);
    }
  }
  document.addEventListener("input", e => {
    const root = rootOf(e);
    if (root && e.target instanceof Element && e.target.matches("textarea,input:not([type]),input[type=text],[contenteditable=true]") && !e.target.closest(example)) sampling.delete(root);
  }, true);
  document.addEventListener("click", action, true);
  document.addEventListener("submit", action, true);
  // Observe transitions only. Initial, restored and newly mounted results have no working transition.
  // MutationObserver delivers a batch after the DOM has settled. The next oldValue on the same root
  // is the current change's new value, even when working and success were committed in the same tick.
  new MutationObserver((changes) => {
    const next = new Map<Element, string | null>();
    const transitions: Array<{ root: Element; before: ReturnType<typeof toolState>; ready: boolean; after: ReturnType<typeof toolState> }> = [];
    for (const change of changes.reverse()) {
      const root = change.target as Element;
      if (!root.matches(TOOL_FRAME)) continue;
      const after = next.has(root) ? next.get(root) : root.getAttribute("data-state");
      next.set(root, change.oldValue);
      transitions.push({ root, ready: after?.trim().toLowerCase() === "ready", before: toolState(change.oldValue), after: toolState(after) });
    }
    for (const { root, before, after, ready } of transitions.reverse()) {
      if (sampling.has(root) || root.closest(example) || root.hasAttribute("data-shipsite-manual-tasks")) continue;
      const run = runs.get(root) ?? { open: false };
      runs.set(root, run);
      const at = selecting.get(root);
      if (at !== undefined && after === "working" && !run.open) {
        selecting.delete(root);
        preparing.set(root, { at, path: location.pathname });
        continue;
      }
      const input = preparing.get(root);
      if (input) {
        if (after === "working") continue;
        preparing.delete(root);
        if (!input.at || input.path !== location.pathname || !mayReport()) continue;
        if (ready || after === "idle") {
          if (ready && mayReport()) trackSeen("file_ready");
          continue;
        }
        const start = toolStep(run, "idle", "working");
        // A long auto-run may have sent an explicit start at selection,
        // outside trackSeen's short duplicate window by the time it ends.
        const reported = w.__shipsiteEvents?.some((row: {name:string; path:string; at:string; kit?:boolean}) =>
          !row.kit && row.name === "task_start" && row.path === input.path && Date.parse(row.at) >= input.at);
        if (start && !reported) trackSeen(start.name, start.props, true);
      }
      const step = toolStep(run, before, after, root.getAttribute("data-error") || root.getAttribute("data-task-reason"));
      if (step?.name === "task_error") failureHint("APP", root);
      else if (after !== "error") root.querySelector?.("[data-ss-fault]")?.remove();
      if (step) trackSeen(step.name, step.props, true);
    }
  }).observe(document.documentElement, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ["data-state"] });
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const control = target?.closest?.("[data-shipsite-export], [data-tool-download], a[download]");
    if (!control) return;
    const root = rootOf(event);
    if (control.closest(example) || (root && sampling.has(root))) return;
    const format = control.getAttribute("data-shipsite-export") || control.getAttribute("data-tool-download") || "";
    const stem = exportStem(control, root);
    trackSeen("export", {
      ...(/^[a-z0-9][a-z0-9_.-]{0,19}$/i.test(format) ? { format } : {}),
      ...(stem ? { track: stem } : {}),
    });
  }, true);
  try { installShipsiteFunnel(trackFunnel, mayReport); } catch { /* the page keeps working */ }
}

// New controls can label a stem. Older splitters emit a pair of local WAV
// links in one finished result. Match only fixed suffixes, never read the
// input name, the download name or a URL into analytics.
function exportStem(control: Element, root: Element | null): "vocals" | "backing" | undefined {
  const explicit = control.getAttribute("data-shipsite-export-track");
  if (explicit !== null) return explicit === "vocals" || explicit === "backing" ? explicit : undefined;
  if (root?.getAttribute("data-capability") !== "separate-song") return;
  const output = control.closest('[data-tool-output][data-state="ready"]');
  if (!output || output.closest(TOOL_FRAME) !== root) return;
  const links = output.querySelectorAll('a[download][href^="blob:"]');
  if (links.length !== 2 || !Array.from(links).every(link => link.closest(TOOL_FRAME) === root)) return;
  const voice = output.querySelector('a[href^="blob:"][download$="-vocals.wav"]');
  const music = output.querySelector('a[href^="blob:"][download$="-backing.wav"]');
  if (!voice || !music) return;
  return control === voice ? "vocals" : control === music ? "backing" : undefined;
}

// A short UTC lookup window, deliberately no visitor id, URL or error payload.
function failureHint(kind: "PAY"|"AUTH"|"APP", root: Element) {
  if (!root?.append || root.querySelector?.("[data-ss-fault]")) return;
  const hint = document.createElement("small");
  hint.dataset.ssFault = kind;
  hint.textContent = " " + kind + "-" + Math.floor(Date.now()/1000).toString(36).toUpperCase();
  root.append(hint);
}

export function SiteEvents(): null {
  const path = usePathname();
  useEffect(() => { watch(); }, []);
  useEffect(() => { pageView(); }, [path]);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const kind = params.get("checkout")==="failed" ? "PAY" : ["login","auth"].some(key=>params.get(key)==="failed") ? "AUTH" : null;
    if (!kind) return;
    const show = () => {
      const target = document.querySelector("[data-shipsite-checkout-retry], [role=alert], main [role=status]");
      if (target) failureHint(kind,target);
    };
    show();
    const timer = setTimeout(show, 1000);
    return () => clearTimeout(timer);
  }, [path]);
  return null;
}

// The site's measurement (platform-owned, the measurement kit: the builder rewrites this file, lib/shipsite-steps.ts,
// lib/shipsite-funnel.js and components/SiteEvents.tsx on every build, so an edit here never ships). Owner 2026-12-10:
// 「所有的数据上报有效性和准确性，看看是否需要优化成机制」: every site re-wrote this helper from prose, and each drifted (a
// wrong body, no page_view, task_start on load, aliases, double fires, no paywall event). The kit reports what the
// platform can see itself, so a site cannot forget it:
//   - page_view on every page (entrance, referrer host and utm_source on a visit's first page);
//   - task_start / task_complete / task_error from the tool's state (ToolFrame's `state`, data-state);
//   - export on a press of a download link (a[download]) or anything marked data-shipsite-export;
//   - paywall_shown and cta_click from the selling funnel's marks (lib/shipsite-funnel.js).
// The site calls track(name, props) only for the plan's own events. A site whose own helper already reported the
// same step at the same moment keeps its report; the kit's is dropped, so nothing counts twice. The kit sees that
// report on a fetch / sendBeacon to /api/_site/events (an in-memory entry alone proves no delivery; an older site's
// helper posts there itself). In "aggregate" mode a browser sending Do Not Track or Global Privacy Control is not
// counted, as the site's privacy page says. An automated browser's events are marked probe: 1 (automated()).
import { eventAliases } from "./shipsite-funnel";
import measurementMode, { firstPartyOnly } from "./shipsite-measure-mode";

type Props = Record<string, string | number | boolean>;
type Recorded = { name: string; path: string; at: string; props?: Props; kit?: boolean };

const canonical = (name: string) => Object.prototype.hasOwnProperty.call(eventAliases, name) ? eventAliases[name] : name;
const NAME = /^[a-z][a-z0-9_]{1,39}$/;
const ROUTE = "/api/_site/events";
/** The same step of the same attempt on the same page within this long is one step. */
const REPEAT_MS = 1_000;
/** How long the kit waits for the site's own helper to report a step it saw, before it reports it itself. */
const OWN_HELPER_MS = 1_200;
const SID_KEY = "shipsite_sid";
const IDLE_MS = 30 * 60_000;

const win = (): any => (typeof window === "undefined" ? null : window);
const hex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

/** This page load's attempt id: in memory only, never kept in the browser. */
let attempt = "";
export function attemptId(): string {
  if (!mayLink()) return "";
  attempt ||= hex(8);
  return attempt;
}

/** The site's consent control calls this once the visitor agrees (measurement mode "session"). */
export function allowMeasurement(allowed = true): void {
  const w = win();
  if (!w || measurementMode !== "session" || w.__shipsiteConsent === allowed) return;
  w.__shipsiteConsent = allowed;
  delete w.__shipsitePricingVisible;
  pending.clear();
  last.clear();
  lastViews.clear();
  ownReports.length = 0;
  ownWalls = new WeakSet();
  attempt = "";
  if (!allowed) {
    try { sessionStorage.removeItem(SID_KEY); sessionStorage.removeItem(exampleKey); } catch { /* storage unavailable */ }
  }
  w.__shipsitePageViews = 0;
  delete w.__shipsiteViewPath;
  if (mayReport()) { pageView(); exampleReady(); }
  // Refresh on withdrawal too. Remove the old reference even when there is no link on screen.
  w.__shipsiteFunnel?.refresh?.();
}

/** Do Not Track or Global Privacy Control: the aggregate mode's privacy page promises these browsers are not counted. */
export function privacySignal(nav: any = win()?.navigator): boolean {
  try {
    return nav?.doNotTrack === "1" || nav?.doNotTrack === "yes" || nav?.msDoNotTrack === "1" || win()?.doNotTrack === "1" || nav?.globalPrivacyControl === true;
  } catch {
    return false;
  }
}

/**
 * A page run by automation (navigator.webdriver: every browser Shipsite drives, its QA, live and outcome checks and its
 * agents' browser, and any bot that runs the page) is nobody's visit: its events carry probe: 1, which Shipsite's copy
 * of the record never counts (app/lib/site-event-sync.ts). Its in-page record and preview rows stay for QA to read.
 */
export function automated(nav: any = win()?.navigator): boolean {
  try {
    return nav?.webdriver === true;
  } catch {
    return false;
  }
}

/** Anonymous counts and linking a visit to an order have separate permissions. */
export function mayReport(): boolean {
  if (measurementMode === "none" || privacySignal()) return false;
  if (measurementMode === "session") return win()?.__shipsiteConsent === true;
  return true;
}

function mayLink(): boolean {
  return measurementMode === "session" && mayReport();
}

// The checkout delegate may also be installed by the site's own helper.
// Allowing an anonymous count alone must never authorize a reference.
const page = win();
if (page) {
  page.__shipsiteCopyExample = copyExample;
  page.__shipsiteExampleReady = exampleReady;
  page.__shipsiteMeasurementAllowed = mayReport;
  page.__shipsiteFunnelLinkAllowed = mayLink;
}

/** The visit's id, only in "session" after consent: 16 hex in sessionStorage, renewed after 30 idle minutes. */
function visitId(): string {
  if (!mayLink()) return "";
  try {
    let kept: { id?: string; at?: number } | null = null;
    try { kept = JSON.parse(sessionStorage.getItem(SID_KEY) || "null"); } catch { /* Replace an unreadable value. */ }
    const age = Date.now() - Number(kept?.at);
    const id = kept?.id && /^[0-9a-f]{16}$/.test(kept.id) && age >= 0 && age < IDLE_MS ? kept.id : hex(8);
    sessionStorage.setItem(SID_KEY, JSON.stringify({ id, at: Date.now() }));
    return id;
  } catch {
    return "";
  }
}

const last = new Map<string, number>();
const lastViews = new Map<string, number>();

// A split audio result offers two independent exports in the same attempt.
// Only these fixed labels distinguish them. Never key on a file name or URL.
function exportTrack(name: string, props: unknown): "vocals" | "backing" | undefined {
  if (name !== "export" || !props || typeof props !== "object") return;
  const track = (props as Props).track;
  if (track === "vocals" || track === "backing") return track;
}

/** Reports the site's own helper sent to the events route itself (name, when), for trackSeen; the kit's own sends excluded. */
const ownReports: Array<{ name: string; path: string; at: number; track?: string }> = [];
const pending = new Set<() => void>();
let ownWalls = new WeakSet<object>();
function wallToken(props: unknown): object | undefined {
  // A site may have installed an older delegate. Without an exact
  // match keep the kit impression, even if another wall just fired.
  try {
    if (!mayReport()) return;
    const funnel = win()?.__shipsiteFunnel;
    if (mayLink() && (!funnel?.ref || (props as Props | undefined)?.ref !== funnel.ref)) return;
    return funnel?.wallToken?.(props) || undefined;
  }
  catch { return undefined; }
}
function sentBySite(name: string, path: string, at: number, props?: unknown, receipt?: Promise<Response>): void {
  if (canonical(name) === "paywall_shown") {
    const wall = path === win()?.location.pathname && wallToken(props);
    if (wall && typeof wall === "object") {
      // A reply belongs to the original render, not to the element that
      // happens to be on screen when the network catches up.
      const walls = ownWalls;
      if (!receipt) walls.add(wall);
      else receipt.then(r => { if (r.ok && !r.redirected) walls.add(wall); }, (): void => undefined);
    }
    return;
  }
  const report = { name: canonical(name), path, at, track: exportTrack(canonical(name), props) };
  const record = () => {
    ownReports.push(report);
    if (ownReports.length > 100) ownReports.shift();
  };
  if (receipt) receipt.then(r => { if (r.ok !== false) record(); }, (): void => undefined);
  else record();
}
let kitSending = false;

function isEventsRoute(url: unknown): boolean {
  const w = win();
  if (!w || kitSending) return false;
  try {
    const href = typeof url === "string" || url instanceof URL ? String(url) : (url as { url?: string } | null)?.url;
    if (!href) return false;
    const target = new URL(href, w.location.href);
    return target.origin === new URL(w.location.href).origin && target.pathname === ROUTE;
  } catch {
    return false;
  }
}

/** Notes a fetch / sendBeacon to /api/_site/events the kit did not make: the site's own helper reported that event. */
export function noteOwnReport(url: unknown, body: unknown, receipt?: Promise<Response>): void {
  if (!isEventsRoute(url)) return;
  const w = win();
  const at = Date.now();
  const path = w.location.pathname || "/";
  const note = (text: string) => {
    try {
      const body = JSON.parse(text);
      for (const sent of Array.isArray(body?.events) ? body.events : [body]) {
        const name = [sent?.name, sent?.eventName, sent?.event].find((value) => typeof value === "string" && NAME.test(value));
        if (name) sentBySite(name, typeof sent.path === "string" ? sent.path : path, at, sent.props, receipt);
      }
    } catch { /* not an event body */ }
  };
  if (typeof body === "string") note(body);
  else if (typeof Blob !== "undefined" && body instanceof Blob) body.text().then(note, (): undefined => undefined);
}

// Pair legacy anonymous helpers on the actual click, not on a timer.
// Neither the checkout URL nor the site's own request is changed. A
// consent-linked press must keep the delegate's checkout reference.
type Press = {
  event: Event;
  requests: Map<object, Promise<boolean>>;
  sent?: { kit: boolean; plan: string; key: string };
};
let press: Press | undefined;
function notePress(body: unknown, response: Promise<Response>) {
  if (!press?.event.eventPhase || typeof body !== "string" || !mayReport()) return;
  try {
    const sent = JSON.parse(body);
    if (sent?.name !== "cta_click" || sent.path !== win()?.location.pathname) return;
    const tag = wallToken(sent.props);
    if (tag) press.requests.set(tag, response.then(r => r.ok === true && !r.redirected, () => false));
  } catch { /* no proof */ }
}

export function trackFunnel(name: string, props: Props): void {
  if (name === "paywall_shown") return trackSeen(name, props);
  const w = win();
  const current = press;
  const tag = name === "cta_click" && current?.event.eventPhase && mayReport() && wallToken(props);
  if (!w || !current || !tag) return track(name, props, { kit: true });
  for (const send of pending) send();
  const path = w.location.pathname;
  const fallback = () => {
    if (pending.delete(fallback)) track(name, props, { kit: true, path });
  };
  pending.add(fallback);
  // A helper may be installed either side of the delegate. Give its
  // listener the rest of this dispatch. Navigation always flushes first.
  w.setTimeout(() => {
    if (!pending.has(fallback)) return;
    const receipt = current.requests.get(tag);
    if (!receipt) return fallback();
    receipt.then(ok => { if (ok) pending.delete(fallback); else fallback(); });
    w.setTimeout(fallback, OWN_HELPER_MS);
  }, 0);
}

/** Once per page: see the site's own fetch / sendBeacon reports, so a step its helper already sent is not sent again. */
function watchOwnReports(): void {
  const w = win();
  if (!w || w.__shipsiteOwnReports) return;
  w.__shipsiteOwnReports = true;
  if (measurementMode === "aggregate") w.addEventListener?.("click", (event: Event) => {
    if (!(event.target as Element | null)?.closest?.("[data-shipsite-cta],[data-shipsite-checkout]")) return;
    const current = { event, requests: new Map<object, Promise<boolean>>() };
    press = current;
    w.setTimeout(() => { if (press === current) press = undefined; }, 0);
  }, true);
  w.addEventListener?.("pagehide", () => { for (const send of pending) send(); });
  if (measurementMode === "session") w.addEventListener?.("shipsite:analytics-consent", (event: CustomEvent) => allowMeasurement(event.detail === true));
  try {
    const send = w.fetch;
    if (typeof send === "function") w.fetch = (...args: any[]) => {
      const response = send.apply(w, args);
      if (args[1]?.body && isEventsRoute(args[0])) {
        notePress(args[1].body, response);
        noteOwnReport(args[0], args[1].body, response);
      }
      return response;
    };
    const nav = w.navigator;
    const beacon = nav?.sendBeacon;
    if (typeof beacon === "function") nav.sendBeacon = (...args: any[]) => { const ok = beacon.apply(nav, args); if (ok) noteOwnReport(args[0], args[1]); return ok; };
  } catch { /* the page keeps its own fetch */ }
}
watchOwnReports();

/** Report one event: the in-page record, every analytics platform the page loads (production), and the site's own record. */
export function track(name: string, props: Readonly<Record<string, unknown>> = {}, options: { kit?: boolean; path?: string; transition?: boolean } = {}): void {
  const w = win();
  if (!w || !NAME.test(name)) return;
  name = canonical(name);
  if (name === "cta_click") for (const send of pending) send();
  const path = options.path || w.location.pathname || "/";
  if (name.startsWith("sample_share_") && (!mayLink() || !visitId())) return;
  // Older helpers pass untyped records. Filter before recording or forwarding.
  const body: Props = {};
  for (const [field, value] of Object.entries(props ?? {})) {
    if (field === "__proto__" || field === "site_version_id") continue;
    if (typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) body[field] = value;
  }
  // Older callers can still supply their own ids. Strip these before
  // sending an anonymous count to either the site or an analytics vendor.
  if (!mayLink()) {
    for (const field of Object.keys(body)) {
      if (/^(?:sid|shipsite_sid|session_?id|attempt_?id|ref|sfr|shipsite_ref)$/i.test(field)) delete body[field];
    }
  } else if (/^(?:task_|cta_click$|paywall_shown$|price_view$|export$)/.test(name) && !body.attempt_id) body.attempt_id = attemptId();
  // Mirror the platform exclusion contract. Never forward QA run ids.
  const marked = (v: unknown) => v === 1 || v === true || (typeof v === "string" && /^(1|true)$/i.test(v.trim()));
  if (automated() || [body.self_test, body.own_or_test, body.ownOrTest, body.is_test, body.qa_probe].some(marked)
    || marked(body.probe) || marked(body.synthetic) || marked(body.test)
    || body.livemode === false || body.livemode === 0 || /^(false|0)$/i.test(String(body.livemode).trim())
    || /^(test|sandbox)$/i.test(String(body.mode).trim()) || /^(probe|smoke|deploy_probe)_/i.test(name)
    || [body.test_run_id,body.testRunId].some(value => typeof value === "string" && value.trim())) body.probe = 1;
  else delete body.probe;
  delete body.test_run_id;
  delete body.testRunId;
  if (firstPartyOnly) {
    for (const field of Object.keys(body)) if (/^(referrer|referer|source|utm_.*)$/i.test(field)) delete body[field];
  }
  const stem = exportTrack(name, body);
  if (name === "export" && !stem) delete body.track;
  const keyFor = (step: string) => `${body.sample_code ?? ""}|${body.probe || 0}|${step}|${path}|${String(body.attempt_id ?? "")}|${body.offer_id ?? ""}|${body.variant ?? ""}|${body.moment ?? ""}|${stem ?? ""}`;
  const now = Date.now();
  // A delegated plan link can also call track() in its own React handler.
  // Pair only the two senders inside that dispatch. A plan alone cannot
  // stand in for a different offer, another press or a checkout request.
  const click = name === "cta_click" && press?.event.eventPhase && mayReport() ? press : undefined;
  const plan = body.plan_id;
  const tag = click && typeof plan === "string" && /^[\w.-]{1,40}$/.test(plan) &&
    (body.offer_id === undefined || body.offer_id === plan) && body.offer === undefined
    ? { kit: !!options.kit, plan, key: JSON.stringify([path, body.moment, body.variant, body.probe,
        body.sample, body.demo, body.source, body.sample_code]) } : undefined;
  const previous = click?.sent;
  if (tag && previous && tag.kit !== previous.kit && tag.plan === previous.plan && tag.key === previous.key) return;
  // The observer already verified an actual transition on a particular tool.
  // For manual callbacks, a new start/end pair can finish in a single tick.
  const recent = name === "page_view" ? lastViews : last;
  const key = keyFor(name);
  if (!options.transition && now - (recent.get(key) ?? 0) < REPEAT_MS) return;
  if (name === "task_start") {
    recent.delete(keyFor("task_complete"));
    recent.delete(keyFor("task_error"));
  } else if (name === "task_complete" || name === "task_error") recent.delete(keyFor("task_start"));
  if (click && tag) click.sent = tag;
  recent.set(key, now);
  if (!options.kit && mayReport()) sentBySite(name, path, now, body);
  (w.__shipsiteEvents ||= []).push({ name, path, at: new Date(now).toISOString(), props: body, ...(options.kit ? { kit: true } : {}) } satisfies Recorded);
  if (!mayReport()) return;
  if (firstPartyOnly && process.env.NEXT_PUBLIC_BUILD_ENV === "production" && body.probe) return;
  // The production loaders own vendor page views. Sending another GA4
  // page_view here doubles automatic views. Forward only custom actions.
  if (!firstPartyOnly && name !== "page_view" && !name.startsWith("sample_share_") && process.env.NEXT_PUBLIC_BUILD_ENV === "production" && !body.probe) {
    try { w.gtag?.("event", name, body); } catch { /* a vendor's failure is never the page's */ }
    try { w.plausible?.(name, { props: body }); } catch { /* idem */ }
    try { w.clarity?.("event", name); w.clarity?.("set", "funnel_step", name); } catch { /* idem */ }
  }
  const sid = visitId();
  // A provider may return the reference even if the browser closed while
  // reporting the CTA. Keep it on the consenting view too, first-party only.
  const ref = sid && w.__shipsiteFunnel?.ref;
  const firstParty: Props = name === "page_view" && sid && typeof ref === "string" && /^[0-9a-f]{16}$/.test(ref)
    ? { ...body, ref } : body;
  // Capture the build that rendered this page, including an old tab after a release.
  // Only the site's own endpoint receives this marker. It is never a visit id.
  // A cached HTML document and its scripts can come from different releases.
  // Keep the event unassigned if two sources disagree, even on duplicate tags.
  const versions = new Set<unknown>();
  try {
    const build = process.env.NEXT_PUBLIC_SHIPSITE_VERSION_ID;
    if (build) versions.add(build);
  } catch { /* static bundles without process */ }
  const selector = 'meta[name="shipsite-version"]';
  const markers = w.document?.querySelectorAll?.(selector) ?? [w.document?.querySelector?.(selector)];
  for (const marker of markers) if (marker?.content) versions.add(marker.content);
  const version = versions.size === 1 ? versions.values().next().value : undefined;
  // Some deployed Workers take the first 12 properties before validating them.
  // Put attribution and exclusion fields ahead of optional tool details, only
  // after stripping disallowed identifiers and caller-provided versions.
  const tagged: Props = {};
  if (typeof version === "string" && /^ver_[a-zA-Z0-9_.-]{1,124}$/.test(version)) tagged.site_version_id = version;
  for (const field of ["probe", "entrance", "attempt_id", "ref", "retry", "sample", "demo", "source", "offer_id", "variant", "moment", "plan_id"]) {
    const value = firstParty[field];
    if (value !== undefined) tagged[field] = value;
  }
  // Integer keys sort before all string keys in JSON and are not event fields.
  for (const [field, value] of Object.entries(firstParty)) {
    if (!/^[0-9]+$/.test(field) && field !== "__proto__") tagged[field] = value;
  }
  const payload = JSON.stringify({ name, path, props: tagged, sid });
  kitSending = true;
  try {
    try {
      if (w.navigator?.sendBeacon?.(ROUTE, new Blob([payload], { type: "application/json" }))) return;
    } catch { /* falls through to fetch */ }
    // A keepalive fetch whose answer is never read stays open, and the page never goes idle: its body is cancelled.
    w.fetch(ROUTE, { method: "POST", body: payload, keepalive: true, headers: { "content-type": "application/json" } })
      .then((response: Response) => response.body?.cancel()).catch((): undefined => undefined);
  } finally {
    kitSending = false;
  }
}

/** Defer only to an actual report on this page, never a queue entry or a different route.
 * Flush on pagehide before navigation can discard the timer. A buy press flushes any pending impression. */
export function trackSeen(name: string, props: Readonly<Record<string, unknown>> = {}, transition = false): void {
  const w = win();
  if (!w) return;
  // A pre-consent action must not turn into a consenting action just
  // because the helper's duplicate-detection timer fired later.
  if (measurementMode === "session" && !mayReport()) return;
  const path = w.location.pathname || "/";
  const wall = canonical(name) === "paywall_shown" ? wallToken(props) : undefined;
  const stem = exportTrack(canonical(name), props);
  const seenAt = Date.now();
  if (!mayReport()) return track(name, props, { kit: true, transition });
  const send = () => {
    if (!pending.delete(send)) return;
    if (wall) {
      if (ownWalls.delete(wall)) return;
    } else {
      const match = ownReports.findIndex((report) =>
        report.name === canonical(name) && report.path === path && (!stem || !report.track || stem === report.track)
        && Math.abs(report.at - seenAt) <= OWN_HELPER_MS);
      if (match >= 0) {
        // One successful manual report covers at most one observed tool step.
        if (transition) ownReports.splice(match, 1);
        return;
      }
    }
    track(name, props, { kit: true, path, transition });
  };
  pending.add(send);
  w.setTimeout(send, OWN_HELPER_MS);
}

/** page_view for the page now shown; the visit's first page says where it came from (a host and utm_source, never a URL). */
export function pageView(): void {
  const w = win();
  if (!w) return;
  if (measurementMode === "session" && !mayReport()) return;
  // Header, Footer and ToolFrame may hydrate or remount seconds apart.
  // Deduplicate by the displayed route, not by elapsed time. A -> B -> A
  // is three views even if all three render within the helper grace period.
  const path = w.location.pathname || "/";
  if (w.__shipsiteViewPath === path) return;
  if (w.__shipsiteViewPath != null) {
    for (const send of pending) send();
    lastViews.clear();
    ownWalls = new WeakSet();
    for (let i = ownReports.length - 1; i >= 0; i--) {
      if (ownReports[i]?.name === "page_view" && ownReports[i]?.path !== path) ownReports.splice(i, 1);
    }
  }
  w.__shipsiteViewPath = path;
  const props: Props = {};
  let host = "";
  try { host = w.document?.referrer ? new URL(w.document.referrer).hostname : ""; } catch { host = ""; }
  const navigation = w.performance?.getEntriesByType?.("navigation")?.[0] as { type?: string } | undefined;
  const first = !(w.__shipsitePageViews > 0);
  if (first) w.addEventListener?.("shipsite:login-start", () => {
    if (mayReport()) track("login_start", {}, { kit: true });
  });
  w.__shipsitePageViews = (w.__shipsitePageViews || 0) + 1;
  if (first && host !== w.location.hostname && navigation?.type !== "reload" && navigation?.type !== "back_forward") {
    props.entrance = true;
    if (host) props.referrer = host;
    const query = new URLSearchParams(w.location.search);
    for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content"]) {
      if (key !== "utm_source" && !props.utm_source) break;
      const [tag, duplicate] = query.getAll(key);
      if (!tag || duplicate != null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(tag)) continue;
      if (key === "utm_content" && !/^bl_[0-9a-f]{8}-[0-9a-f]{3}$/.test(tag)) continue;
      props[key] = tag.toLowerCase();
    }
  }
  // Record the entrance before the visitor can open checkout, even if
  // navigation happens during the usual own-helper detection delay.
  if (measurementMode === "session") track("page_view", props, { kit: true });
  else trackSeen("page_view", props);
  // A return parameter is only a browser observation. Never accept a paid
  // status or a payment identifier here. Don't replay it on refresh.
  if (first && navigation?.type !== "reload" && navigation?.type !== "back_forward") {
    const returns = new URLSearchParams(w.location.search).getAll("checkout");
    if (returns.length === 1 && /^(cancelled|canceled|failed)$/.test(returns[0]!)) {
      track(returns[0] === "failed" ? "checkout_failure_return" : "checkout_cancel_return", {}, { kit: true });
    }
  }
  delete w.__shipsitePricingVisible;
  if (/^\/(?:pricing|plans)\/?$/.test(path) && mayReport()) {
    w.__shipsitePricingVisible = () => {
      if (w.location.pathname !== path || !mayReport()) return;
      delete w.__shipsitePricingVisible;
      trackSeen("price_view", { where: "pricing", moment: "page" });
    };
    w.__shipsiteFunnel?.refresh?.();
  }
}

// Only the public, synthesized homepage example opts in. Never copy the
// current URL, title, file, effect settings, result or visitor identifier.
const exampleKey = "shipsite_synth_links";
function measurableExample() {
  const w = win();
  return w?.location?.pathname === "/" && w.document?.querySelector?.('[data-public-synth="v1"]')
    && mayLink() && !automated() && !w.__shipsiteOwner && !w.__shipsiteTest && visitId();
}
function ownExamples(): string[] {
  const saved = JSON.parse(sessionStorage.getItem(exampleKey) || "[]");
  return saved.filter((item: string) => Number(item.split(":")[1]) > Date.now() - IDLE_MS);
}
async function copyExample() {
  let code = "";
  const sid = measurableExample();
  if (sid) {
    try {
      const own = ownExamples();
      code = hex(12);
      sessionStorage.setItem(exampleKey, JSON.stringify([...own.slice(-63), code + ":" + Date.now()]));
    } catch { code = ""; }
  }
  await navigator.clipboard.writeText(location.origin + "/#public-synth" + (code ? "." + code : ""));
  if (code && measurableExample() === sid) track("sample_share_created", { sample_code: code }, { kit: true, path: "/" });
}
function exampleReady() {
  if (!measurableExample()) return;
  track("sample_share_available", {}, { kit: true, path: "/" });
  const code = /^#public-synth\.([0-9a-f]{24})$/.exec(location.hash)?.[1];
  if (!code) return;
  try {
    if (ownExamples().some(item => item.startsWith(code + ":"))) return;
  } catch { return; }
  track("sample_share_opened", { sample_code: code }, { kit: true, path: "/" });
}

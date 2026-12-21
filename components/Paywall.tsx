"use client";

// The paywall moments' standard cards (Shipsite's starter; the site's engineer owns the file once it is in the tree).
// Owner, 2026-12-04 (conversion system, layer 3): sites stop hand-building paywalls; each moment shows one offer from
// these components, painted with the site's own tokens (the CSS variables its globals.css defines: --accent,
// --on-accent, --surface, --text, --text-muted, --line, --radius, --radius-control).
//
//   - OfferCard (the result, export or return moment): the pain-point title, two or three entitlement bullets from the
//     pricing contract, one large filled button straight to checkout with the entry offer, one terms line, and at most
//     one secondary line (the free workaround).
//   - WaitCompare (the wait moment): directly under the progress indicator from the start of the wait, the free path's
//     estimate beside the paid path's typical time. Soft by default (owner, 2026-12-07: 「等待的过程中可以加付费墙，接受
//     做弱一点，然后出结果后的付费墙做强一点」): one light line with the comparison and a text link, dismissible, shown on
//     the first free run too; `strong` makes it the full card. The strong card belongs after the result (OfferCard).
//     It renders nothing while either number is unknown, or when the paid path is not faster.
//   - LimitCard (the limit moment): inside or right under the control that met the free plan's allowance, the free
//     allowance beside the paid one, one button, the free workaround as one secondary line.
//   - BottomSheet (a phone with no room at the control): the same single offer as a sheet from the bottom, at most
//     once per moment per session; it closes with its button, Esc, back or a tap outside, keeps focus inside while
//     open, never covers the tool's own primary action (keepClear) and never blocks free use. Wider screens show the
//     card in place.
//
// One offer per moment: a page-level registry lets one card hold each moment; a second card for the same moment renders
// nothing (variants of one split test share the moment, since lib/experiments.ts shows only the assigned one). Wrap the
// tool in <PaywallMoments> when a card renders on the server; in the browser the page's own registry is used.
//
// Every word is a prop (lib/ui-strings.ts and the contract), never a literal here, and every price comes from the
// pricing contract's entry offer: offer.button, offer.terms and offer.href are the contract's own (Shipsite's brief
// gives them). The button links /api/pay/checkout only, rel="nofollow" (a crawler that follows it opens a real
// checkout). There is no slot for counts, reviews or deadlines.
//
// Funnel and experiment marks (selling funnel contract): each card carries data-shipsite-paywall with
// data-shipsite-moment, data-shipsite-offer and, when given, data-shipsite-variant; its button carries
// data-shipsite-cta with the same tags, data-shipsite-checkout and data-product. With `experiment` the card also carries
// data-experiment and data-variant (lib/experiments.ts applyExperimentAttributes shows the assigned one).

import { createContext, useContext, useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";

export type PaywallMoment = "wait" | "limit" | "result" | "export" | "return";

/** The entry offer, every field from the pricing contract. */
export type PaywallOffer = {
  /** The offer's id for the funnel (data-shipsite-offer): short, no spaces, such as "studio-intro". */
  id: string;
  /** The plan's tier id (data-product). */
  tierId: string;
  /** The button's words with today's price: "Get Studio — $2 first month". */
  button: string;
  /** The terms line under it: "then $9/month"; null when nothing follows today's price. */
  terms: string | null;
  /** Straight to the plan's checkout: "/api/pay/checkout?plan=studio". */
  href: string;
};

export type PaywallExperiment = { id: string; variant: string };

type Marks = {
  /** The funnel's variant tag (data-shipsite-variant); left out unless given. */
  variant?: string;
  /** The split test this card is a variant of (data-experiment, data-variant). */
  experiment?: PaywallExperiment;
};

const TAG = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;

/** Whether an offer can be shown: words for its button, a funnel id, and a link straight to checkout. */
export function offerIsShowable(offer: PaywallOffer | null | undefined): offer is PaywallOffer {
  return checkoutOffer(offer) !== null;
}

// The entry contract supplies a plan URL and a separate offer id. Carry
// introductory terms through a plain link even without analytics or JS.
function checkoutOffer(offer: PaywallOffer | null | undefined): PaywallOffer | null {
  if (!offer || typeof offer.id !== "string" || !TAG.test(offer.id) || !TAG.test(offer.tierId)
    || typeof offer.button !== "string" || !offer.button.trim() || !/^\/api\/pay\/checkout\/?\?/.test(offer.href)) return null;
  const url = new URL(offer.href, "https://site.invalid");
  const plans = [...url.searchParams.getAll("plan"), ...url.searchParams.getAll("product")];
  const offers = url.searchParams.getAll("offer");
  if (plans.length !== 1 || plans[0] !== offer.tierId || offers.length > 1 || (offers.length === 1 && offers[0] !== offer.id)) return null;
  const tier = offer.tierId.toLowerCase();
  if (offers.length || (offer.id !== tier + "-intro" && offer.id !== tier + "-trial")) return offer;
  url.searchParams.set("offer", offer.id);
  return { ...offer, href: url.pathname + url.search + url.hash };
}

// ---- One offer per moment: the page-level registry ----

export type PaywallRegistry = {
  /** Takes the moment for a card (or confirms it holds it); false when another card holds it. */
  claim(moment: PaywallMoment, id: string, experiment: string | null): boolean;
  /** The claim a mounted card keeps (a render that never mounts lets its claim go after pendingMs). */
  confirm(moment: PaywallMoment, id: string, experiment: string | null): boolean;
  release(moment: PaywallMoment, id: string): void;
  holders(moment: PaywallMoment): string[];
  subscribe(listener: () => void): () => void;
};

/** A registry. pendingMs null keeps unconfirmed claims (a server render, which mounts nothing). */
export function createPaywallRegistry(options: { pendingMs?: number | null } = {}): PaywallRegistry {
  const pendingMs = options.pendingMs === undefined ? 1000 : options.pendingMs;
  const slots = new Map<PaywallMoment, { experiment: string | null; ids: Map<string, boolean> }>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const registry: PaywallRegistry = {
    claim(moment, id, experiment) {
      const slot = slots.get(moment);
      let taken = false;
      if (!slot) { slots.set(moment, { experiment, ids: new Map([[id, false]]) }); taken = true; }
      else if (slot.ids.has(id)) return true;
      else if (experiment && slot.experiment === experiment) { slot.ids.set(id, false); taken = true; }
      if (!taken) return false;
      if (pendingMs !== null && typeof setTimeout === "function") {
        setTimeout(() => { if (slots.get(moment)?.ids.get(id) === false) registry.release(moment, id); }, pendingMs);
      }
      return true;
    },
    confirm(moment, id, experiment) {
      if (!registry.claim(moment, id, experiment)) return false;
      slots.get(moment)?.ids.set(id, true);
      return true;
    },
    release(moment, id) {
      const slot = slots.get(moment);
      if (!slot || !slot.ids.delete(id)) return;
      if (!slot.ids.size) slots.delete(moment);
      notify();
    },
    holders(moment) {
      return [...(slots.get(moment)?.ids.keys() ?? [])];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return registry;
}

const RegistryContext = createContext<PaywallRegistry | null>(null);
let pageRegistry: PaywallRegistry | null = null;

/** The registry for a tree: one per render (server-safe); without it the browser page's own. */
export function PaywallMoments({ children }: { children: ReactNode }) {
  const [registry] = useState(() => createPaywallRegistry({ pendingMs: typeof window === "undefined" ? null : 1000 }));
  return <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>;
}

function useMomentSlot(moment: PaywallMoment, experiment: PaywallExperiment | undefined, eligible: boolean): boolean {
  const provided = useContext(RegistryContext);
  const registry = provided ?? (typeof window === "undefined" ? null : (pageRegistry ??= createPaywallRegistry()));
  const id = useId();
  const group = experiment?.id ?? null;
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  // An incomplete card must not hide a working one later on the same page.
  const mine = eligible && (!registry || registry.claim(moment, id, group));
  useLayoutEffect(() => {
    if (!registry || !eligible) return;
    if (!registry.confirm(moment, id, group)) rerender();
    const off = registry.subscribe(rerender);
    return () => { off(); registry.release(moment, id); };
  }, [registry, moment, id, group, eligible]);
  return mine;
}

// ---- Marks ----

function cardMarks(moment: PaywallMoment, offer: PaywallOffer, marks: Marks): Record<string, string> {
  const out: Record<string, string> = { "data-shipsite-paywall": "", "data-shipsite-moment": moment, "data-shipsite-offer": offer.id };
  if (marks.variant && TAG.test(marks.variant)) out["data-shipsite-variant"] = marks.variant;
  if (marks.experiment) { out["data-experiment"] = marks.experiment.id; out["data-variant"] = marks.experiment.variant; }
  return out;
}

function ctaMarks(moment: PaywallMoment, offer: PaywallOffer, marks: Marks): Record<string, string> {
  const out: Record<string, string> = { "data-shipsite-cta": "", "data-shipsite-moment": moment, "data-shipsite-offer": offer.id, "data-shipsite-checkout": "", "data-product": offer.tierId };
  if (/[?&]offer=/.test(offer.href)) out["data-offer"] = offer.id;
  if (marks.variant && TAG.test(marks.variant)) out["data-shipsite-variant"] = marks.variant;
  return out;
}

// ---- Look: the site's tokens, a fallback where the site defines none ----

const look = {
  card: { boxSizing: "border-box", width: "100%", display: "grid", gap: "12px", padding: "clamp(16px, 4vw, 24px)", border: "2px solid var(--accent, currentColor)", borderRadius: "var(--radius, 12px)", background: "var(--surface, transparent)", color: "var(--text, inherit)", textAlign: "start" },
  title: { margin: 0, fontSize: "var(--type-heading, 1.25rem)", lineHeight: 1.25, fontWeight: 700 },
  list: { margin: 0, paddingInlineStart: "1.25em", listStylePosition: "outside", textAlign: "start", display: "grid", gap: "4px" },
  button: { boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "center", width: "100%", minHeight: "52px", padding: "14px 20px", border: "none", borderRadius: "var(--radius-control, 10px)", background: "var(--accent, CanvasText)", color: "var(--on-accent, Canvas)", fontSize: "1.125rem", fontWeight: 700, lineHeight: 1.3, textAlign: "center", textDecoration: "none", whiteSpace: "normal", overflowWrap: "anywhere", cursor: "pointer" },
  terms: { margin: 0, fontSize: "0.875rem", color: "var(--text-muted, inherit)", textAlign: "center" },
  aside: { margin: 0, fontSize: "0.875rem", color: "var(--text-muted, inherit)" },
  facts: { margin: 0, display: "grid", gap: "8px" },
  fact: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", alignItems: "center", columnGap: "12px", rowGap: "4px" },
  factName: { margin: 0, fontWeight: 600 },
  factValue: { margin: 0, fontVariantNumeric: "tabular-nums", fontWeight: 700 },
  track: { gridColumn: "1 / -1", height: "6px", borderRadius: "999px", background: "var(--line, rgba(127, 127, 127, 0.25))", overflow: "hidden" },
  sheet: { position: "fixed", insetInline: 0, bottom: 0, zIndex: 60, boxSizing: "border-box", display: "grid", gap: "8px", padding: "16px 16px calc(16px + env(safe-area-inset-bottom, 0px))", background: "var(--surface, Canvas)", color: "var(--text, CanvasText)", borderTop: "1px solid var(--line, rgba(127, 127, 127, 0.35))", borderRadius: "var(--radius, 16px) var(--radius, 16px) 0 0", boxShadow: "0 -8px 32px rgba(0, 0, 0, 0.18)", overflowY: "auto", outline: "none" },
  line: { margin: 0, display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 12px", fontSize: "0.875rem", color: "var(--text-muted, inherit)" },
  link: { color: "var(--accent, inherit)", fontWeight: 600, textDecoration: "underline", textUnderlineOffset: "2px", overflowWrap: "anywhere" },
  close: { marginInlineStart: "auto", minWidth: "32px", minHeight: "32px", padding: 0, border: "none", background: "transparent", color: "inherit", font: "inherit", fontSize: "1.125rem", lineHeight: 1, cursor: "pointer" },
  dismiss: { boxSizing: "border-box", width: "100%", minHeight: "44px", padding: "10px 16px", border: "1px solid var(--line, currentColor)", borderRadius: "var(--radius-control, 10px)", background: "transparent", color: "var(--text, inherit)", font: "inherit", fontWeight: 600, cursor: "pointer" },
} satisfies Record<string, CSSProperties>;

const fill = (share: number): CSSProperties => ({ display: "block", height: "100%", width: `${Math.max(4, Math.min(100, Math.round(share * 100)))}%`, background: "var(--accent, currentColor)", borderRadius: "999px" });

/** The heading id a card inside a BottomSheet uses, so the sheet is named by the card's own title. */
const SheetTitleContext = createContext<string | null>(null);

function useTitleId(): string {
  const own = useId();
  return useContext(SheetTitleContext) ?? own;
}

type HeadingLevel = 2 | 3 | 4;

function Title({ level, id, children }: { level: HeadingLevel; id: string; children: ReactNode }) {
  const Tag = (`h${level}` as "h2" | "h3" | "h4");
  return <Tag id={id} style={look.title}>{children}</Tag>;
}

function Checkout({ moment, offer, marks }: { moment: PaywallMoment; offer: PaywallOffer; marks: Marks }) {
  return (
    <>
      <a href={offer.href} rel="nofollow" {...ctaMarks(moment, offer, marks)} style={look.button}>{offer.button}</a>
      {offer.terms ? <p style={look.terms}>{offer.terms}</p> : null}
    </>
  );
}

// ---- OfferCard ----

export type OfferCardProps = Marks & {
  /** The result, the export or download, or a return visit. */
  moment?: "result" | "export" | "return";
  offer: PaywallOffer;
  /** The pain just met or the value just felt, in one line. */
  title: string;
  /** What the plan adds, from the contract's entitlements: two or three; more are not shown. */
  bullets: readonly string[];
  /** The free path that still works (one secondary line). */
  workaround?: string | null;
  headingLevel?: HeadingLevel;
};

export function OfferCard({ moment = "result", offer: source, title, bullets, workaround, headingLevel = 3, ...marks }: OfferCardProps) {
  const offer = checkoutOffer(source);
  const mine = useMomentSlot(moment, marks.experiment, !!offer && !!title?.trim());
  const titleId = useTitleId();
  if (!mine || !offer) return null;
  const shown = bullets.map((line) => line.trim()).filter(Boolean).slice(0, 3);
  return (
    <section aria-labelledby={titleId} {...cardMarks(moment, offer, marks)} style={look.card}>
      <Title level={headingLevel} id={titleId}>{title}</Title>
      {shown.length ? <ul style={look.list}>{shown.map((line) => <li key={line}>{line}</li>)}</ul> : null}
      <Checkout moment={moment} offer={offer} marks={marks} />
      {workaround?.trim() ? <p style={look.aside}>{workaround}</p> : null}
    </section>
  );
}

// ---- WaitCompare ----

const positive = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** A duration in the page's language: seconds under 90 s, minutes under 90 min, else hours. */
export function formatWait(seconds: number, lang?: string): string {
  const [amount, unit] = seconds < 90 ? [Math.max(1, Math.round(seconds)), "second"] : seconds < 5400 ? [Math.round(seconds / 60), "minute"] : [Math.round(seconds / 360) / 10, "hour"];
  try {
    return new Intl.NumberFormat(lang, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: 1 }).format(amount);
  } catch {
    return `${amount} ${unit === "second" ? "s" : unit === "minute" ? "min" : "h"}`;
  }
}

/** Whether a wait comparison has real numbers to show: both known, and the paid path faster. */
export function waitIsComparable(freeSeconds: number | null | undefined, paidSeconds: number | null | undefined): boolean {
  return positive(freeSeconds) && positive(paidSeconds) && paidSeconds < freeSeconds;
}

export type WaitCompareProps = Marks & {
  offer: PaywallOffer;
  /** The pain of this wait, in one line. */
  title: string;
  /** The free path's estimate for this job, from the tool's live estimate; unknown renders nothing. */
  freeSeconds: number | null | undefined;
  /** The paid path's typical time for this job, from the contract or measured runs; unknown renders nothing. */
  paidSeconds: number | null | undefined;
  /** The two rows' names: "Free, on your device" and "Studio, on our server". */
  freeLabel: string;
  paidLabel: string;
  lang?: string;
  formatSeconds?: (seconds: number) => string;
  headingLevel?: HeadingLevel;
  /** The full card instead of the light line; the wait stays soft unless a reliable experiment says otherwise. */
  strong?: boolean;
  /** The light line's close control's accessible name ("Hide"); the line is dismissible only with it. */
  dismissLabel?: string;
};

export function WaitCompare({ offer: source, title, freeSeconds, paidSeconds, freeLabel, paidLabel, lang, formatSeconds, headingLevel = 3, strong = false, dismissLabel, ...marks }: WaitCompareProps) {
  const offer = checkoutOffer(source);
  const mine = useMomentSlot("wait", marks.experiment, !!offer && !!title?.trim() && waitIsComparable(freeSeconds, paidSeconds));
  const titleId = useTitleId();
  const [hidden, setHidden] = useState(false);
  if (hidden || !mine || !offer) return null;
  const free = freeSeconds as number;
  const paid = paidSeconds as number;
  const say = formatSeconds ?? ((seconds: number) => formatWait(seconds, lang));
  if (!strong) {
    // The light line: the pain and the comparison in one row, a text link to the same checkout, never over the tool.
    const hide = () => setHidden(true);
    return (
      <p id={titleId} {...cardMarks("wait", offer, marks)} style={look.line}>
        <span>{title} · {freeLabel} {say(free)} · {paidLabel} {say(paid)}</span>
        <a href={offer.href} rel="nofollow" {...ctaMarks("wait", offer, marks)} style={look.link}>{offer.button}</a>
        {offer.terms ? <span>{offer.terms}</span> : null}
        {dismissLabel ? <button type="button" style={look.close} aria-label={dismissLabel} onClick={hide}>×</button> : null}
      </p>
    );
  }
  return (
    <section aria-labelledby={titleId} {...cardMarks("wait", offer, marks)} style={look.card}>
      <Title level={headingLevel} id={titleId}>{title}</Title>
      <dl style={look.facts}>
        <div style={look.fact}>
          <dt style={look.factName}>{freeLabel}</dt>
          <dd style={look.factValue}>{say(free)}</dd>
          <span aria-hidden="true" style={look.track}><span style={fill(1)} /></span>
        </div>
        <div style={look.fact}>
          <dt style={look.factName}>{paidLabel}</dt>
          <dd style={look.factValue}>{say(paid)}</dd>
          <span aria-hidden="true" style={look.track}><span style={fill(paid / free)} /></span>
        </div>
      </dl>
      <Checkout moment="wait" offer={offer} marks={marks} />
    </section>
  );
}

// ---- LimitCard ----

/** The free allowance beside the paid one: paid null is unlimited. */
export type PlanAllowance = { free: number; paid: number | null; unit: string };

/** Whether an allowance pair is real: a free allowance above 0, and a paid one that is larger (or unlimited). */
export function allowanceIsComparable(pair: PlanAllowance | null | undefined): pair is PlanAllowance {
  if (!pair || !positive(pair.free)) return false;
  return pair.paid === null || (positive(pair.paid) && pair.paid > pair.free);
}

/** An amount in its unit: an Intl unit (megabyte, minute, second, …) in the page's language, else the number and the unit as given. */
export function formatAllowance(value: number, unit: string, lang?: string): string {
  try {
    return new Intl.NumberFormat(lang, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: 1 }).format(value);
  } catch {
    return `${new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(value)} ${unit}`.trim();
  }
}

export type LimitCardProps = Marks & {
  offer: PaywallOffer;
  /** What just happened at the control, in one line, with the visitor's number. */
  title: string;
  limit: PlanAllowance;
  /** The two rows' names: "Free" and "Studio". */
  freeLabel: string;
  paidLabel: string;
  /** The words for an unlimited paid allowance; required when limit.paid is null. */
  unlimitedLabel?: string;
  /** The free path that still works ("Trim it to 20 MB and blend for free"), one secondary line. */
  workaround?: string | null;
  lang?: string;
  formatValue?: (value: number) => string;
  /** The card's id, for the control's aria-describedby. */
  id?: string;
};

export function LimitCard({ offer: source, title, limit, freeLabel, paidLabel, unlimitedLabel, workaround, lang, formatValue, id, ...marks }: LimitCardProps) {
  const offer = checkoutOffer(source);
  const mine = useMomentSlot("limit", marks.experiment, !!offer && !!title?.trim()
    && allowanceIsComparable(limit) && (limit.paid !== null || !!unlimitedLabel?.trim()));
  const titleId = useTitleId();
  if (!mine || !offer) return null;
  const say = formatValue ?? ((value: number) => formatAllowance(value, limit.unit, lang));
  return (
    <div id={id} role="group" aria-labelledby={titleId} {...cardMarks("limit", offer, marks)} style={look.card}>
      <p id={titleId} role="alert" style={look.title}>{title}</p>
      <dl style={look.facts}>
        <div style={look.fact}>
          <dt style={look.factName}>{freeLabel}</dt>
          <dd style={look.factValue}>{say(limit.free)}</dd>
        </div>
        <div style={look.fact}>
          <dt style={look.factName}>{paidLabel}</dt>
          <dd style={look.factValue}>{limit.paid === null ? unlimitedLabel : say(limit.paid)}</dd>
        </div>
      </dl>
      <Checkout moment="limit" offer={offer} marks={marks} />
      {workaround?.trim() ? <p style={look.aside}>{workaround}</p> : null}
    </div>
  );
}

// ---- BottomSheet ----

const SHEET_KEY = "shipsite_sheet:";
const seenInMemory = new Set<string>();

type SeenStore = Pick<Storage, "getItem" | "setItem">;

function sessionStore(): SeenStore | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** Whether this moment's sheet was shown in this tab's session. */
export function sheetSeen(moment: PaywallMoment, store: SeenStore | null = sessionStore()): boolean {
  try {
    if (store?.getItem(SHEET_KEY + moment) === "1") return true;
  } catch { /* the memory record below */ }
  return seenInMemory.has(moment);
}

export function markSheetSeen(moment: PaywallMoment, store: SeenStore | null = sessionStore()): void {
  seenInMemory.add(moment);
  try { store?.setItem(SHEET_KEY + moment, "1"); } catch { /* kept in memory for this page */ }
}

/** The least height a sheet needs; less room above the keyboard line keeps the card in place. */
export const SHEET_MIN_ROOM_PX = 180;

/**
 * How an open offer shows: as the sheet on a phone the first time this session, in place on a wider screen, after
 * the sheet was shown once, or when the sheet would cover the tool's primary action; nothing while closed.
 */
export function sheetMode(input: { open: boolean; phone: boolean; seen: boolean; room: number | null }): "sheet" | "inline" | "none" {
  if (!input.open) return "none";
  if (!input.phone || input.seen) return "inline";
  if (input.room !== null && input.room < SHEET_MIN_ROOM_PX) return "inline";
  return "sheet";
}

/** The focus index Tab moves to inside the sheet, wrapping at both ends. */
export function nextFocusIndex(count: number, current: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (current < 0) return backwards ? count - 1 : 0;
  return backwards ? (current - 1 + count) % count : (current + 1) % count;
}

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

export type BottomSheetProps = {
  moment: PaywallMoment;
  /** The moment is here and the inline space is too small for the card. */
  open: boolean;
  /** Called when the visitor closes it (the button, Esc, back, a tap outside). */
  onClose: () => void;
  /** The close button's words ("Not now"). */
  notNowLabel: string;
  /** The tool's primary action: the sheet never covers it. */
  keepClear?: RefObject<HTMLElement | null>;
  /** What counts as a phone. */
  phoneQuery?: string;
  /** One card: OfferCard, WaitCompare or LimitCard. */
  children: ReactNode;
};

export function BottomSheet({ moment, open, onClose, notNowLabel, keepClear, phoneQuery = "(max-width: 640px)", children }: BottomSheetProps) {
  const [shown, setShown] = useState<{ mode: "sheet" | "inline" | "none"; room: number | null }>({ mode: "none", room: null });
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const titleId = useId();

  // Decided once each time the moment opens, so marking it seen does not move a sheet already on screen.
  useEffect(() => {
    if (!open) { setShown({ mode: "none", room: null }); return; }
    const phone = typeof window.matchMedia === "function" && window.matchMedia(phoneQuery).matches;
    const clear = keepClear?.current?.getBoundingClientRect();
    const room = clear ? Math.floor(window.innerHeight - Math.max(0, clear.bottom) - 8) : null;
    const mode = sheetMode({ open, phone, seen: sheetSeen(moment), room });
    if (mode === "sheet") markSheetSeen(moment);
    setShown({ mode, room });
  }, [open, moment, phoneQuery, keepClear]);

  const asSheet = shown.mode === "sheet";
  useEffect(() => {
    if (!asSheet) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheetRef.current?.focus();
    let closed = false;
    const close = (fromHistory: boolean) => {
      if (closed) return;
      closed = true;
      closeRef.current();
      if (!fromHistory && (window.history.state as { shipsiteSheet?: string } | null)?.shipsiteSheet === moment) window.history.back();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(false); };
    const onPop = () => close(true);
    const onPointer = (event: PointerEvent) => { if (sheetRef.current && event.target instanceof Node && !sheetRef.current.contains(event.target)) close(false); };
    window.history.pushState({ ...(window.history.state ?? {}), shipsiteSheet: moment }, "");
    document.addEventListener("keydown", onKey);
    window.addEventListener("popstate", onPop);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("pointerdown", onPointer, true);
      if (!closed && (window.history.state as { shipsiteSheet?: string } | null)?.shipsiteSheet === moment) window.history.back();
      before?.focus();
    };
  }, [asSheet, moment]);

  const trapTab = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab" || !sheetRef.current) return;
    const items = Array.from(sheetRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    const next = nextFocusIndex(items.length, items.indexOf(document.activeElement as HTMLElement), event.shiftKey);
    if (next < 0) return;
    event.preventDefault();
    items[next]!.focus();
  };

  const dismiss = () => onClose();

  if (shown.mode === "none") return null;
  if (shown.mode === "inline") return <>{children}</>;
  const room = shown.room;
  return (
    <div ref={sheetRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-shipsite-sheet={moment} onKeyDown={trapTab} style={{ ...look.sheet, maxHeight: room === null ? "85vh" : `${room}px` }}>
      <SheetTitleContext.Provider value={titleId}>{children}</SheetTitleContext.Provider>
      <button type="button" style={look.dismiss} onClick={dismiss}>{notNowLabel}</button>
    </div>
  );
}

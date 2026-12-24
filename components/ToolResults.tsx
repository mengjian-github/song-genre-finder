"use client";

// Platform-owned. Also usable as a standalone React module in an imported site.
// Authors supply real local renderings, never executable markup from a review.
import { useEffect, useState, type ReactNode } from "react";

type Comparison = {
  label: string;
  output: ReactNode;
  release: string;
  inputId: string;
  planId: string;
};
export type ResultExample = {
  id: string;
  label: string;
  before?: ReactNode;
  result: ReactNode;
  paid?: Comparison;
};
export type ToolResultsProps = {
  title: string;
  samples: readonly ResultExample[];
  labels: { sample: string; before: string; result: string; tryIt: string };
  // This must enter the selected fixture in the real editor without replacing a visitor's draft.
  onTry?: (sampleId: string) => void;
  busy?: boolean;
  // Only pass after verifying this release's public offer and same-input paid output in isolation.
  verifiedOffer?: { release: string; planId: string; available: boolean };
};

// No layout changes to the primary tool. In a ToolFrame use the result area only
// while empty, or mount immediately below the tool. Keep controls outside forms.
const panel = {
  display: "grid", gap: "0.875rem", minWidth: 0, width: "100%", maxWidth: "100%",
  textAlign: "start", overflowWrap: "anywhere", boxSizing: "border-box",
} as const;
const card = {
  margin: 0, minWidth: 0, padding: "clamp(10px,2vw,20px)", borderRadius: "var(--ss-radius, 12px)",
  border: "1px solid color-mix(in srgb,currentColor 23%,transparent)",
} as const;
const control = {
  color: "inherit", border: "1px solid currentColor", borderRadius: "var(--ss-radius, 9px)",
  padding: "8px 14px", minHeight: 42, font: "inherit", whiteSpace: "normal",
  maxWidth: "100%", overflowWrap: "anywhere", cursor: "pointer",
} as const;

function usable(value: ReactNode) {
  return value != null && typeof value !== "boolean" &&
    (typeof value !== "string" || !!value.trim()) && (!Array.isArray(value) || value.length > 0);
}

export function ToolResults({ title, samples, labels, onTry, busy, verifiedOffer }: ToolResultsProps) {
  const [selected, select] = useState("");
  const cases = samples.filter((s, i) => s.id && s.label.trim() && usable(s.result) &&
    samples.findIndex(x => x.id === s.id) === i);
  const item = cases.find(s => s.id === selected) ?? cases[0];
  if (!item) return null;
  const paid = item.paid;
  const compare = paid && usable(item.before) && usable(paid.output) && paid.label.trim() && verifiedOffer?.available === true &&
    !!paid.planId && paid.planId === verifiedOffer.planId && !!paid.release &&
    paid.release === verifiedOffer.release && paid.inputId === item.id;
  return (
    <section aria-label={title} data-shipsite-results="v1" data-shipsite-sample="" style={panel}>
      <style>{'[data-shipsite-results="v1"] :is(img,video,audio,svg,canvas){max-width:100%}[data-shipsite-results="v1"] :is(img,video){height:auto}[data-shipsite-results="v1"] button:focus-visible{outline:2px solid currentColor;outline-offset:2px}'}</style>
      <div><strong>{title}</strong> <span>· {labels.sample}</span></div>
      {cases.length > 1 && <div role="group" aria-label={title} style={{display:"flex",flexWrap:"wrap",gap:8}}>
        {cases.map(s => <button type="button" key={s.id} disabled={busy} aria-pressed={s.id === item.id}
          style={{ ...control, fontWeight:s.id === item.id ? 700 : 400,
            background:s.id === item.id ? "color-mix(in srgb,currentColor 12%,transparent)" : "transparent" }}
          onClick={() => select(s.id)}>{s.label}</button>)}
      </div>}
      <div key={item.id} aria-live="polite" style={{display:"grid",gap:12,minWidth:0,
        gridTemplateColumns:"repeat(auto-fit,minmax(min(100%, 15rem),1fr))"}}>
        {usable(item.before) && <figure style={card} data-shipsite-before="">
          <figcaption>{labels.before}</figcaption>{item.before}
        </figure>}
        <figure style={card} data-shipsite-result="">
          <figcaption>{labels.result} · {item.label}</figcaption>{item.result}
        </figure>
        {compare && <figure style={card} data-shipsite-paid-preview="">
          <figcaption>{paid.label}</figcaption>{paid.output}
        </figure>}
      </div>
      {onTry && <div><button type="button" disabled={busy} data-shipsite-try=""
        onClick={() => onTry(item.id)} style={{...control,background:"transparent"}}>{labels.tryIt}</button></div>}
    </section>
  );
}

type Review = { id: string; rating: number; comment: string; date: string };
function publicReview(row: Review) {
  return !!row && typeof row.id === "string" && !!row.id &&
    Number.isInteger(row.rating) && row.rating >= 1 && row.rating <= 5 &&
    typeof row.comment === "string" && !!row.comment.trim() && row.comment.length <= 1000 &&
    typeof row.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.date);
}

// Bind enabled to the site's live testimonials switch. Only the consent-filtered
// feed can supply comments. No fabricated totals, private replies or rating schema.
export function ToolTestimonials({ enabled, title, minimum = 5 }: {
  enabled: boolean; title: string; minimum?: number;
}) {
  return enabled ? <LiveTestimonials title={title} minimum={minimum} /> : null;
}

function LiveTestimonials({ title, minimum }: { title: string; minimum: number }) {
  const [rows, setRows] = useState<Review[]>([]);
  useEffect(() => {
    let request: AbortController | undefined;
    const refresh = () => {
      request?.abort();
      setRows([]);
      if (document.hidden) return;
      const controller = new AbortController();
      request = controller;
      void fetch("/api/conversion-proof", { cache:"no-store", credentials:"omit", redirect:"error",
        signal:controller.signal }).then(async response => {
        if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return;
        const data = await response.json();
        if (controller.signal.aborted || !Array.isArray(data?.testimonials)) return;
        const seen = new Set<string>();
        const list: Review[] = [];
        for (const row of data.testimonials.slice(0, 6)) {
          if (!publicReview(row) || seen.has(row.id)) continue;
          seen.add(row.id);
          list.push(row);
        }
        setRows(list);
      }).catch(() => {});
    };
    refresh();
    document.addEventListener("visibilitychange",refresh);
    return () => {
      request?.abort();
      document.removeEventListener("visibilitychange",refresh);
    };
  }, []);
  if (!Number.isInteger(minimum) || minimum < 3 || rows.length < minimum) return null;
  return <section style={panel} data-shipsite-proof="" aria-label={title}>
    <strong>{title}</strong>
    {rows.slice(0,3).map(row => <figure key={row.id} style={card}>
      <blockquote style={{margin:0,whiteSpace:"pre-wrap"}}>{row.comment}</blockquote>
      <figcaption>{row.rating}/5 · <time dateTime={row.date}>{row.date}</time></figcaption>
    </figure>)}
  </section>;
}

// Use the site's own verified review form, submission and withdrawal flow.
// Never invite on a sample, a click with no delivery, or behind a positive-rating filter.
export function ReviewInvitation({ delivery, label, children }: {
  delivery: "sample" | "pending" | "failed" | "own-delivered";
  label: string;
  children: ReactNode;
}) {
  if (delivery !== "own-delivered" || !usable(children)) return null;
  return <details data-shipsite-review-prompt="" style={card}>
    <summary style={{cursor:"pointer"}}>{label}</summary>{children}
  </details>;
}

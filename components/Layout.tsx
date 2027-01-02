// The page's layout kit (platform-owned: the builder rewrites this file and app/frame.css from the template on every
// build, so an edit here never ships). Owner, 2026-12-10: "把UI和排版做的归整一点…设计可以看看开源方案是怎么做的，既不要模板感，
// 又不要乱排版…把基建打好。尤其是pc端". The geometry is the platform's: widths, the page's lines, the spacing and type scale,
// breakpoints and control sizes live in app/frame.css, and these components render its classes and nothing else. The
// look is the site's: colour, fonts, radius, imagery, motion and every page's composition (which sections, in what
// order, which get a band, Sidebar or Switcher or Grid) come from its own stylesheet and markup.
//
//   - HeroTool: the home's and a tool page's first screen and the first block under the header. It takes two things:
//     the H1, one compact line that reads as the tool's title, and the tool, large and centred on the feature line,
//     filling the first screen at 1440 and on a phone. Owner, 2026-12-11, on BPM Finder: 「工具要保持极致的简洁，极致的大，
//     上面不要放乱七八糟的文字，首屏应该尽快出现，SEO文字放在工具下方做好排版」 (and 12-10: 「工具要简单、大方、专注、聚焦」,
//     Pomofocus ~8M visits, the plainest first screen of three timers). Nothing else sits above the tool: the short
//     answer or intro is `intro`, rendered right under the tool on the content line, and explanation, FAQ, links and
//     the rest of the SEO copy are Sections below it. A sentence, eyebrow, badge or picture written into the head
//     (older markup, `lead`) is moved below the tool by app/frame.css.
//   - ToolFrame: the tool, one bounded frame; given `input` and `result`, they sit side by side or stacked by the
//     frame's own width, the result in place. `options`: the settings most visitors leave alone, folded in one closed
//     fold after the tool's content, labelled by `optionsLabel` in the page's language (required; no default). Fields / Field: label | control | value rows on one grid, so slider tracks line up.
//     Dropzone and PrimaryAction: the upload area and the one filled primary button (not ready: same colour, faded,
//     with a hint).
//   - Section: one section on the page's lines, its heading on top, its parts below; prose reads at 80ch (36em in
//     CJK) on the content line, Points, Cards, tables and anything wide take the feature line; `aside` shares the row,
//     `band` paints the section's ground full-bleed; on a long read the page's "On this page" index sits beside it.
//   - Points and Cards: two or three columns by their own width; one card is a full row and no count leaves one card
//     alone in a row of three; their rows line up across columns.
//   - Closing: the page's one closing section, one line and one action. Header: the brand, at most four links and one
//     second-level menu, the account at the right of the same row, one drawer when the header is narrow; a link that
//     repeats the brand or points home is dropped (the brand is the way home). Footer: every inner page, in columns.
//   - Container: the feature width, centred, for anything outside the kit's blocks. Anything else a page puts straight
//     in <main> sits on the feature line too (app/frame.css), so nothing reaches the window's edge.
//   - Faq, Plans / PlanCard, Brand, Dropzone's `file` + `choose` and the ss-secondary button: the parts agents used to
//     invent class names for that nothing styled (Key Finder, Bank Statement Converter, 2026-12-11). Copy strings in
//     Section's lead, Points, Faq and PlanCard keep their markdown links as links (inline()).
//   - Measurement (components/SiteEvents.tsx, mounted by Header, Footer and ToolFrame): page_view on every page, the
//     tool's steps from ToolFrame's `state`, export on a download press, the paywall's and the buy button's marks. The
//     site passes the tool's state and calls track() (lib/shipsite-events.ts) only for the plan's own events.

import "../app/frame.css";
import { Children, Fragment, isValidElement } from "react";
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react";
import { PageIndex } from "./PageIndex";
import { ShipsiteHeaderMenu } from "./ShipsiteHeaderMenu";
import { ShipsitePlanAction } from "./ShipsitePlanAction";
import { SiteEvents } from "./SiteEvents";

/**
 * A page that reads long: three or more titled reading sections side by side in one parent, no aside and no tool.
 * Its sections keep the feature line's left at desktop width and PageIndex sits beside them; the same test in
 * app/frame.css and in PageIndex, so the rail is reserved before any script runs.
 */
export const INDEXED_PAGE = ":is(main, div, article, section):has(> .ss-section[data-reading][aria-labelledby] ~ .ss-section[data-reading][aria-labelledby] ~ .ss-section[data-reading][aria-labelledby]):not(:has(.ss-body[data-aside], [data-operation], .ss-tool))";

const join = (...names: Array<string | false | null | undefined>) => names.filter(Boolean).join(" ");

/** The feature width, centred: for anything a page places outside the kit's blocks. */
export function Container({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={join("ss-container", className)}>{children}</div>;
}

export type HeroToolProps = {
  /** Optional ToolResults below the full-size tool, never an extra hero above it. */
  examples?: ReactNode;
  /** Inline content for the page's H1. The kit renders the heading element. */
  title: ReactNode;
  /** The tool (a ToolFrame), placed on the feature line right under the H1. */
  children: ReactNode;
  /** The short answer or intro (the page's heroText): rendered right under the tool on the content line, never above it. */
  intro?: ReactNode;
  /** @deprecated The older name of `intro`: rendered under the tool as well. */
  lead?: ReactNode;
  id?: string;
  className?: string;
};

const MARKDOWN_LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;
/** Link targets copy may carry: site-relative, http(s), mailto; anything else (javascript:, data:) stays plain text. */
const SAFE_HREF = /^(?:[/#?]|https?:\/\/|mailto:)/i;

// A paired marker in prose, not an exponent, identifier or an unfinished price.
// Match within one line, never inside a link target. React escapes the text.
const EMPHASIS = /(?<![\w*~\\])(\*\*|~~)([^\s*~\n](?:[^*~\n]{0,238}[^\s*~\n])?)\1(?![\w*~])/g;
function emphasis(text: string, offset: number): ReactNode {
  if (!text.includes("**") && !text.includes("~~")) return text;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(EMPHASIS)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const Tag = match[1] === "**" ? "strong" : "del";
    parts.push(<Tag key={offset + match.index}>{match[2]}</Tag>);
    last = match.index + match[0].length;
  }
  if (!last) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Plain text, paired emphasis and safe markdown links. Site markup passes through. */
export function inline(node: ReactNode): ReactNode {
  if (typeof node !== "string") return node;
  if (!node.includes("](")) return emphasis(node, 0);
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of node.matchAll(MARKDOWN_LINK)) {
    if (match.index > last) parts.push(emphasis(node.slice(last, match.index), last));
    const label = emphasis(match[1], match.index);
    parts.push(SAFE_HREF.test(match[2]) ? <a key={match.index} href={match[2]}>{label}</a> : label);
    last = match.index + match[0].length;
  }
  if (last < node.length) parts.push(emphasis(node.slice(last), last));
  return parts;
}

/** A string is prose (a paragraph per blank-line block, its links live); anything else is the site's own markup. */
const paragraphBreak = /\r?\n(?:[ \t]*\r?\n)+/;
const paragraph = (node: ReactNode) => (typeof node === "string" || typeof node === "number"
  ? <>{String(node).split(paragraphBreak).filter((text) => text.trim()).map((text, index) => <p key={index}>{inline(text)}</p>)}</>
  : node);

// A component or fragment may return its own paragraphs. A surrounding
// <p> would close early on HTML parse and force React to rebuild the page.
const plainSlot = (value: ReactNode) => value == null || typeof value !== "object";

// A nested heading closes its parent in the HTML parser, leaving an empty
// labelled heading and breaking hydration. Keep the kit's level and anchor.
// Older sites may supply a heading with inline formatting or its own link target.
function headingContent(node: ReactNode, sectionId?: string): ReactNode {
  if (Array.isArray(node)) return Children.map(node, child => headingContent(child, sectionId));
  if (!isValidElement<HTMLAttributes<HTMLSpanElement>>(node)) return node;
  if (node.type === Fragment) return headingContent(node.props.children, sectionId);
  if (typeof node.type !== "string" || !/^h[1-6]$/.test(node.type)) return node;
  const { id, children, ...attributes } = node.props;
  const anchor = sectionId && (id === sectionId || id === sectionId + "-title") ? undefined : id;
  const content = headingContent(children, sectionId);
  return anchor || Object.keys(attributes).length
    ? <span id={anchor} {...attributes}>{content}</span>
    : content;
}

/** The first screen, first under the header: the H1 and the tool, nothing else above it; the short answer under the tool. */
export function HeroTool({ title, intro, lead, children, id, className, examples }: HeroToolProps) {
  const titleId = id ? `${id}-title` : undefined;
  const below = [lead, intro].filter((node) => node !== undefined && node !== null && node !== false && node !== "");
  return (
    <section id={id} aria-labelledby={titleId} className={join("ss-hero ss-lines", className)}>
      <div className="ss-hero-head">
        <h1 id={titleId}>{headingContent(title, id)}</h1>
      </div>
      <div className="ss-hero-tool">{children}</div>
      {examples ? <div className="ss-tool-examples">{examples}</div> : null}
      {below.length ? <div className="ss-hero-intro">{below.map((node, index) => <Fragment key={index}>{paragraph(node)}</Fragment>)}</div> : null}
    </section>
  );
}

export type ToolFrameProps = ToolFrameBase & (
  | { options?: undefined; optionsLabel?: undefined }
  | {
      /** The settings most visitors leave alone: folded in one closed <details> after the tool's content. */
      options: ReactNode;
      /** The fold's label in the page's language ("More options", "Plus d'options", "更多选项"): required, the kit has no default. */
      optionsLabel: string;
    }
);

type ToolFrameBase = {
  /** The section's anchor: the Closing's action links back to it (`#<id>`). */
  id?: string;
  /** An accessible name for the tool region, in the page's language. */
  label?: string;
  /** What the visitor gives the tool (a Dropzone, Fields, a text box). With `result`, the two share the frame. */
  input?: ReactNode;
  /** A live preview or result. Pass null before there is output, or mark its hint data-state="empty". */
  result?: ReactNode;
  /** Anything else the tool shows, below input and result (or the whole tool when it has no such split). */
  children?: ReactNode;
  /**
   * The tool's state, as the site holds it: idle, working (it runs on the visitor's input), success (its result is
   * there; "result" too) or error. The kit reports task_start when it turns working, task_complete or task_error when
   * that run ends: the site never sends them itself, and nothing fires on page load.
   */
  state?: "idle" | "working" | "success" | "result" | "error";
  /** With state error: a short code of the site's own (too_large, unsupported_format, timeout, provider_error), never the error's text. */
  error?: string;
  className?: string;
};

/** The tool: one bounded frame; input and result side by side or stacked by the frame's own width, options folded. */
export function ToolFrame({ id, label, input, result, options, optionsLabel, children, state, error, className }: ToolFrameProps) {
  const split = Boolean(input && result && typeof result !== "string" && typeof result !== "number");
  return (
    <section id={id} aria-label={label} className={join("ss-tool", className)} data-operation="" data-state={state} data-error={state === "error" ? error : undefined}>
      <SiteEvents />
      {input || result ? (
        <div className="ss-tool-body" data-split={split ? "" : undefined}>
          {input ? <div className="ss-tool-part">{input}</div> : null}
          {result ? <div className="ss-tool-part">{result}</div> : null}
        </div>
      ) : null}
      {children}
      {options ? (
        <details className="ss-tool-more">
          <summary>{optionsLabel}</summary>
          <div className="ss-tool-part">{options}</div>
        </details>
      ) : null}
    </section>
  );
}

/** Use columns for two or three short settings with labels above. Keep long inputs and sliders on aligned rows. */
export function Fields({ children, className, columns }: { children: ReactNode; className?: string; columns?: 2 | 3 }) {
  return <div className={join("ss-fields", className)} data-columns={columns}>{children}</div>;
}

/** One label | control | value row of Fields (a slider and its reading, a select, an input). */
export function Field({ label, htmlFor, value, children, className }: { label: ReactNode; htmlFor?: string; value?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={join("ss-field", className)}>
      <label className="ss-field-label" htmlFor={htmlFor}>{label}</label>
      <div className="ss-field-control">{children}</div>
      {value !== undefined && value !== null ? <output className="ss-field-value" htmlFor={htmlFor}>{value}</output> : null}
    </div>
  );
}

// Keep links, components and zero. Empty slots need neither an upload
// button nor a column or number in a list.
function hasSlotContent(value: ReactNode): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(hasSlotContent);
  return value != null && typeof value !== "boolean";
}

/**
 * The upload area. Give `file` the site's <input type="file"> and `choose`
 * the button text in the page's language. Without a label, keep the
 * browser's localized file picker visible and in the tab order.
 */
export function Dropzone({ children, className, over, file, choose }: { children?: ReactNode; className?: string; over?: boolean; file?: ReactNode; choose?: ReactNode }) {
  const native = Boolean(file) && !hasSlotContent(choose);
  return (
    <div className={join("ss-drop", className)} data-over={over ? "" : undefined} data-native-file={native ? "" : undefined}>
      {children}
      {native ? file : file ? <label className="ss-file ss-secondary">{choose}{file}</label> : null}
    </div>
  );
}

/** The tool's one filled primary button. Not ready: the same colour, faded, with the hint saying what it waits for. */
export function PrimaryAction({ hint, className, children, type = "button", ...button }: ButtonHTMLAttributes<HTMLButtonElement> & { hint?: ReactNode }) {
  const notReady = Boolean(button.disabled || button["aria-disabled"] === true || button["aria-disabled"] === "true");
  const Hint = plainSlot(hint) ? "p" : "div";
  return (
    <div className="ss-action">
      <button type={type} {...button} className={join("ss-primary", className)}>{children}</button>
      {notReady && hint ? <Hint className="ss-hint">{hint}</Hint> : null}
    </div>
  );
}

export type SectionProps = {
  /** The section's anchor; its heading gets `${id}-title` (and, on a long read, its line in the page's index). */
  id?: string;
  title?: ReactNode;
  /** One or two sentences under the heading. */
  lead?: ReactNode;
  /** What the section already has that belongs beside its prose: a figure, a table, key numbers, a worked example. */
  aside?: ReactNode;
  /** Paint the section's own ground, full-bleed (the site's --surface-alt). */
  band?: boolean;
  /** 2 by default; 1 only for a page whose h1 is the section's heading. */
  level?: 1 | 2 | 3;
  className?: string;
  children?: ReactNode;
};

const READING_TAGS = new Set(["p", "ul", "ol", "dl", "h3", "h4", "blockquote", "details"]);

/** A part that reads in an 80ch column: prose, a list, a question. Points, Cards, tables and anything else are wide. */
function readsInColumn(child: ReactNode): boolean {
  if (typeof child === "string" || typeof child === "number") return true;
  return isValidElement(child) && (child.type === Faq || (typeof child.type === "string" && READING_TAGS.has(child.type)));
}

/** A table scrolls inside its own frame on a phone instead of widening the page; a copy string is its paragraphs, links live. */
function framed(child: ReactNode, index: number): ReactNode {
  if (typeof child === "string" || typeof child === "number") return <Fragment key={`copy-${index}`}>{paragraph(child)}</Fragment>;
  return isValidElement(child) && child.type === "table" ? <div key={child.key ?? undefined} className="ss-scroll">{child}</div> : child;
}

/** One section of the page: the heading on top, the parts below it, the system's spacing between and around them. */
export function Section({ id, title, lead, aside, band, level = 2, className, children }: SectionProps) {
  // A lead may carry several authored paragraphs. Preserve their boundaries
  // without wrapping an element supplied by the site in another paragraph.
  const paragraphs = typeof lead === "string" && paragraphBreak.test(lead);
  const Lead = !paragraphs && plainSlot(lead) ? "p" : "div";
  const Heading = `h${level}` as "h1" | "h2" | "h3";
  const titleId = id && title ? `${id}-title` : undefined;
  const body = Children.toArray(children);
  const reading = !aside && body.length > 0 && body.every(readsInColumn);
  // A single React child may contain a whole FAQ. Only split a short, known
  // paragraph from its heading. Nested content keeps the full reading column.
  const only = body.length === 1 ? body[0] : null;
  const text = isValidElement<{ children?: ReactNode }>(only) && only.type === "p" ? only.props.children : only;
  const brief = reading && level !== 1 && typeof title === "string" && title.trim().length > 0 && title.length <= 64 && !lead &&
    typeof text === "string" && text.length <= 320 && !text.includes("\n");
  return (
    <section id={id} aria-labelledby={titleId} className={join("ss-section ss-lines", band && "ss-band", className)} data-reading={reading ? "" : undefined} data-brief={brief ? "" : undefined}>
      <div className="ss-container">
        {title || lead ? (
          <div className="ss-head">
            {title ? <Heading id={titleId}>{headingContent(title, id)}</Heading> : null}
            {lead ? <Lead className={join("ss-lead lead", paragraphs && "ss-flow")}>
              {paragraphs ? paragraph(lead) : inline(lead)}
            </Lead> : null}
          </div>
        ) : null}
        {body.length || aside ? (
          <div className="ss-body" data-aside={aside ? "" : undefined}>
            <div className="ss-flow">{body.map(framed)}</div>
            {aside ? <aside className="ss-flow">{aside}</aside> : null}
          </div>
        ) : null}
      </div>
      {reading && titleId ? <PageIndex indexedPage={INDEXED_PAGE} /> : null}
    </section>
  );
}

export type Point = { title?: ReactNode; text?: ReactNode; body?: unknown; key?: string };

// Older native pages pass a section step through as { title, body }.
// Explicit text (including empty or null) wins. Some records also carry
// unrelated data in body, so only accept prose or a rendered element.
function pointCopy({ text, body }: Point): ReactNode {
  if (text !== undefined) return text;
  return typeof body === "string" || isValidElement(body) ? body : null;
}

function pointDescription(item: Point) {
  const copy = pointCopy(item);
  if (!hasSlotContent(copy)) return null;
  if (item.text !== undefined) return <span>{inline(copy)}</span>;
  return <div className="ss-flow">{paragraph(copy)}</div>;
}

/** Columns `count` points take at full width: two or four in two, three or more in three. */
export function pointColumns(count: number): number {
  if (count <= 1) return 1;
  return count === 2 || count === 4 ? 2 : 3;
}

// At three columns a description has room for roughly 35 Latin characters
// per line. Avoid a column of seven or more lines beside one half its depth.
// Count the visible label of an inline link, never its URL.
function pointTrio(items: readonly Point[]) {
  if (items.length !== 3) return undefined;
  const lengths = items.map((item) => {
    if (!textOf(item.title).trim()) return 0;
    return textOf(inline(pointCopy(item))).trim().replace(/\s+/g, " ").replace(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g, "xx").length;
  });
  const shortest = Math.min(...lengths);
  const longest = Math.max(...lengths);
  if (!shortest) return undefined;
  return longest >= 240 && longest >= shortest * 1.5 ? "rows" : "columns";
}

/** A list whose markers sit on their item's first line. */
export function Points({ items: supplied, ordered, className }: { items: readonly Point[]; ordered?: boolean; className?: string }) {
  const items = supplied.filter((item) => hasSlotContent(item.title) || hasSlotContent(pointCopy(item)));
  if (!items.length) return null;
  const List = ordered ? "ol" : "ul";
  // An authored sequence like "1 — Read", "2 — Reply" already has its markers.
  // Require the entire visible run so ranges, amounts and partial lists keep their counters.
  const numbered = ordered && items.length > 1 && items.every(({ title }, index) =>
    typeof title === "string" && /^\s*0?(\d+)(?:\s+[—–]|[.)])\s+\p{L}/u.exec(title)?.[1] === String(index + 1));
  return (
    <div className="ss-set">
      <List className={join("ss-points", className)} data-columns={String(pointColumns(items.length))} data-trio={pointTrio(items)} data-numbered={numbered || undefined}>
        {items.map((item, index) => (
          <li key={item.key ?? index}>
            <div className="ss-point">
              {hasSlotContent(item.title) ? <strong className="ss-point-title">{inline(item.title)}</strong> : null}
              {pointDescription(item)}
            </div>
          </li>
        ))}
      </List>
    </div>
  );
}

/** How many columns `count` cards take at full width so a row seldom holds one card alone (see Cards). */
export function cardColumns(count: number): number {
  if (count <= 3) return Math.max(1, count);
  if (count === 4) return 2;
  for (const columns of [3, 4]) if (count % columns !== 1) return columns;
  return 3;
}

/** A set of cards that fills its rows (one per child; the cards' own look is the site's). */
export function Cards({ children, className }: { children: ReactNode; className?: string }) {
  const cards = Children.toArray(children);
  if (!cards.length) return null;
  const columns = cardColumns(cards.length);
  // A count no column count divides well (13, 25) gives its last card the whole row; so does an odd count in two.
  const lone = cards.length > 1 && cards.length % columns === 1;
  return (
    <div className="ss-set">
      <div className={join("ss-cards", className)} data-columns={String(columns)} data-lone={lone ? "" : undefined} data-odd={cards.length % 2 === 1 ? "" : undefined}>{cards}</div>
    </div>
  );
}

/** The page's one closing section: its heading, one line, one action (the site's own button, back to the tool). */
export function Closing({ id, title, line, action, className }: { id?: string; title: ReactNode; line?: ReactNode; action: ReactNode; className?: string }) {
  return (
    <Section id={id} title={title} lead={line} band className={join("ss-closing", className)}>
      <div className="ss-closing-action">{action}</div>
    </Section>
  );
}

export type FaqEntry = { question: ReactNode; answer: ReactNode; key?: string };

/** Questions as rows that open to their answer (the answer's markdown links live); put it in a Section. */
export function Faq({ items, className }: { items: readonly FaqEntry[]; className?: string }) {
  if (!items.length) return null;
  return (
    <div className={join("ss-faq", className)}>
      {items.map((item, index) => (
        <details key={item.key ?? index} className="ss-faq-item">
          <summary>{item.question}</summary>
          <div className="ss-faq-answer">{paragraph(item.answer)}</div>
        </details>
      ))}
    </div>
  );
}

/**
 * The pricing plans side by side, filling their row by their own width; put it in a Section. `periods`: the
 * monthly / yearly switch's two labels in the page's language, which shows the cards whose `billing` matches (a card
 * without `billing` shows under both); `defaultPeriod` is the one checked first. Keep both recurring variants inside
 * this one Plans, with billing="month" and billing="year" on the respective PlanCard. Render a shared card only once.
 * For complex labels, pass the group's accessible name in the page's language as `periods.label`.
 */
export function Plans({ children, periods, defaultPeriod = "month", className }: { children: ReactNode; periods?: { month: ReactNode; year: ReactNode; label?: string }; defaultPeriod?: "month" | "year"; className?: string }) {
  const label = periods?.label ?? (typeof periods?.month === "string" && typeof periods.year === "string" ? `${periods.month} / ${periods.year}` : undefined);
  return (
    <div className={join("ss-plans-wrap", className)}>
      {periods ? (
        <fieldset className="ss-plan-periods" aria-label={label}>
          {(["month", "year"] as const).map((period) => (
            <label key={period}><input type="radio" name="ss-billing" value={period} defaultChecked={period === defaultPeriod} />{periods[period]}</label>
          ))}
        </fieldset>
      ) : null}
      <div className="ss-plans">{children}</div>
    </div>
  );
}

/** One plan: its name, price and period, terms, what it includes, and its one action (the site's checkout link). */
export function PlanCard({ name, price, period, terms, features, action, featured, billing, children, className }: {
  name: ReactNode; price: ReactNode; period?: ReactNode; terms?: ReactNode; features?: readonly ReactNode[];
  action?: ReactNode; featured?: boolean; billing?: "month" | "year"; children?: ReactNode; className?: string;
}) {
  const Amount = plainSlot(price) ? "span" : "div";
  const Period = plainSlot(period) ? "span" : "div";
  const Price = Amount === "span" && Period === "span" ? "p" : "div";
  const Terms = plainSlot(terms) ? "p" : "div";
  return (
    <article className={join("ss-plan", className)} data-featured={featured ? "" : undefined} data-billing={billing}>
      <h3 className="ss-plan-name">{headingContent(name)}</h3>
      <Price className="ss-plan-price"><Amount className="ss-plan-amount">{price}</Amount>{period ? <Period className="ss-plan-period">{period}</Period> : null}</Price>
      {terms ? <Terms className="ss-plan-terms">{inline(terms)}</Terms> : null}
      {features?.length ? <ul className="ss-plan-features">{features.map((feature, index) => <li key={index}>{inline(feature)}</li>)}</ul> : null}
      {children}
      {action ? <ShipsitePlanAction>{action}</ShipsitePlanAction> : null}
    </article>
  );
}

/** The site's name with its mark on one line, linking home: Header's `brand`. */
export function Brand({ name, logo, href = "/", className }: { name: ReactNode; logo?: ReactNode; href?: string; className?: string }) {
  // siteConfig.brandLogo is the builder's public path. Other strings may be initials.
  // ReactNode includes iterables, so the path has to be a string before it is an img src.
  const mark = typeof logo === "string" && logo === "/brand/logo.svg" ? <img src={logo} alt="" width={32} height={32} /> : logo;
  return (
    <a className={join("ss-brand", className)} href={href}>
      {mark ? <span className="ss-brand-mark" aria-hidden="true">{mark}</span> : null}
      <span className="ss-brand-name">{name}</span>
    </a>
  );
}

export type HeaderGroup = { label: ReactNode; links: ReactNode };

/** Links the header row shows; the rest go into its one second-level menu, and every page is in the footer. */
export const HEADER_LINKS_MAX = 4;

/** The plain text of a node, to compare a link's words with the brand's. */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return "";
}

const words = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** A header link that repeats the brand or points home: the brand already is the way home (pitch-changer.app, 2026-12-10). */
function repeatsBrand(link: ReactNode, brandText: string): boolean {
  if (!isValidElement(link)) return false;
  const href = (link.props as { href?: unknown }).href;
  if (typeof href === "string" && /^(?:\.?\/)?(?:index\.html)?$/.test(href.trim())) return true;
  const said = words(textOf(link));
  return Boolean(said) && said === brandText;
}

/**
 * The site's header row: the brand, at most four links and one second-level menu (Guides) grouped together, and the
 * account and any plan badge at the right end of the same row. When the header is narrow the links and the menu fold
 * into one drawer and the actions stay on the row. Each link is the site's own <a> (with its aria-current); every
 * inner page is listed in the Footer, so a link left out of the row is still one click away.
 */
export function Header({ brand, links, group, actions, menuLabel = "Menu", className }: {
  brand: ReactNode;
  links?: ReactNode;
  group?: HeaderGroup;
  actions?: ReactNode;
  /** The drawer button's accessible name, in the page's language. */
  menuLabel?: string;
  className?: string;
}) {
  const brandText = words(textOf(brand));
  const all = Children.toArray(links).filter((link) => !repeatsBrand(link, brandText));
  const row = all.slice(0, HEADER_LINKS_MAX);
  const more = [...all.slice(HEADER_LINKS_MAX), ...Children.toArray(group?.links)];
  return (
    <header className={join("ss-header ss-lines", className)} data-chrome="site">
      <SiteEvents />
      <div className="ss-header-row">
        {brand}
        {row.length || (group && more.length) ? (
          <nav className="ss-header-nav">
            {row}
            {group && more.length ? (
              <ShipsiteHeaderMenu className="ss-header-group">
                <summary>{group.label}</summary>
                <div className="ss-header-drop">{more}</div>
              </ShipsiteHeaderMenu>
            ) : null}
          </nav>
        ) : null}
        <div className="ss-header-actions">
          {actions}
          {all.length || more.length ? (
            <ShipsiteHeaderMenu className="ss-header-menu">
              <summary aria-label={menuLabel}>
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M3 6h14M3 10h14M3 14h14" /></svg>
              </summary>
              <nav className="ss-header-drawer" aria-label={menuLabel}>{all}{Children.toArray(group?.links)}</nav>
            </ShipsiteHeaderMenu>
          ) : null}
        </div>
      </div>
    </header>
  );
}

/** The site's footer: one column per group of links (every inner page is in one), then the small print. */
export function Footer({ children, smallprint, className }: { children: ReactNode; smallprint?: ReactNode; className?: string }) {
  return (
    <footer className={join("ss-footer ss-lines", className)} data-chrome="site">
      <SiteEvents />
      <div className="ss-container">
        <div className="ss-footer-columns">{children}</div>
        {smallprint ? <div className="ss-footer-small">{smallprint}</div> : null}
      </div>
    </footer>
  );
}


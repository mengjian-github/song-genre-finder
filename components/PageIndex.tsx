"use client";

// The page's "On this page" index (Shipsite's starter, with components/Layout.tsx; the site's engineer owns the file once
// it is in the tree). Owner, 2026-12-07, on mashup-maker.com at 1440 ("排版依旧存在只排半边的问题"; then "这里的排版有点太
// 贴近了，没有间距" on a hand-made index): a long guide or legal page sets its prose at 80ch on the container's left and
// this index in the width beside it, so no half of the screen is empty. Nobody writes it: Section renders it on a
// reading section, and the first one on a page whose sections make it a long read (Layout.tsx INDEXED_PAGE: three or
// more titled reading sections, no aside, no tool) lists the page's section headings, sticky beside the prose from the
// first of them to the last. The rail it sits in is reserved by Layout.tsx's CSS before any script runs, so nothing
// moves when it appears; on a phone there is no rail and no index.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/** "On this page" in the languages a site may serve; another language shows the list without the word. */
const LABELS: Record<string, string> = {
  en: "On this page", zh: "本页内容", ja: "このページの内容", ko: "이 페이지의 내용", es: "En esta página", pt: "Nesta página",
  fr: "Sur cette page", de: "Auf dieser Seite", it: "In questa pagina", nl: "Op deze pagina", ru: "На этой странице",
  pl: "Na tej stronie", tr: "Bu sayfada", id: "Di halaman ini", vi: "Trên trang này", th: "ในหน้านี้", ar: "في هذه الصفحة", hi: "इस पृष्ठ पर",
};

type Entry = { id: string; title: string };
type Index = { entries: Entry[]; sections: HTMLElement[]; label: string | null };

/** Mounted inside a reading Section; renders nothing on the server and nothing unless it is its page's first. */
export function PageIndex({ indexedPage }: { indexedPage: string }) {
  const mark = useRef<HTMLSpanElement>(null);
  const nav = useRef<HTMLElement>(null);
  const [index, setIndex] = useState<Index | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const section = mark.current?.closest<HTMLElement>(".ss-section");
    const page = section?.parentElement;
    if (!section || !page || !page.matches(indexedPage)) return;
    const siblings = Array.from(page.children) as HTMLElement[];
    if (siblings.find((el) => el.matches(".ss-section[data-reading][aria-labelledby]")) !== section) return;
    const sections = siblings.slice(siblings.indexOf(section)).filter((el) => el.matches(".ss-section[aria-labelledby]:not(.ss-closing)") && el.id);
    const entries = sections.map((el) => ({ id: el.id, title: (document.getElementById(el.getAttribute("aria-labelledby") ?? "")?.textContent ?? "").trim() }));
    const lang = (document.documentElement.lang || "en").toLowerCase().split("-")[0] ?? "en";
    setIndex({ entries, sections, label: LABELS[lang] ?? null });
  }, [indexedPage]);

  // Sticky beside the prose from the first indexed heading to the end of the last indexed section.
  useLayoutEffect(() => {
    if (!index) return;
    const track = index.sections[0]?.querySelector<HTMLElement>(":scope > .ss-container");
    let frame = 0;
    const place = () => {
      frame = 0;
      const box = nav.current;
      if (!box || !box.getClientRects().length) return;
      if (track && !track.getClientRects().length) {
        box.style.visibility = "hidden";
        return;
      }
      const host = box.parentElement?.parentElement;
      const stickyTop = host ? Number.parseFloat(getComputedStyle(host).top) || 0 : 0;
      const first = index.sections[0]?.querySelector("h2, h3") ?? index.sections[0];
      const last = index.sections[index.sections.length - 1]?.querySelector(":scope > .ss-container") ?? index.sections[index.sections.length - 1];
      if (!first || !last) return;
      // The rail is the reading sections' own second column, measured, so the index lines up whatever font it has.
      const grid = box.parentElement;
      if (track && grid && host) {
        const style = getComputedStyle(track);
        if (/px\s+\S+px/.test(style.gridTemplateColumns)) {
          // The portal lives outside the site's reading wrapper. Match both
          // edges as well as the columns, even when the wrapper is off centre.
          const rail = host.getBoundingClientRect();
          const reading = track.getBoundingClientRect();
          grid.style.inlineSize = "auto";
          grid.style.marginLeft = `${reading.left - rail.left}px`;
          grid.style.marginRight = `${rail.right - reading.right}px`;
          grid.style.direction = style.direction;
          grid.style.gridTemplateColumns = style.gridTemplateColumns;
          grid.style.columnGap = style.columnGap;
        }
      }
      const start = first.getBoundingClientRect().top;
      const end = last.getBoundingClientRect().bottom;
      const top = Math.min(Math.max(stickyTop, start), end - box.offsetHeight);
      // Keep the index below the introduction even when the recipe disables
      // transforms for visitors who prefer reduced motion.
      box.style.position = "relative";
      box.style.top = `${Math.round(top - stickyTop)}px`;
      box.style.visibility = top >= window.innerHeight || top + box.offsetHeight <= 0 ? "hidden" : "";
      let current = 0;
      index.sections.forEach((el, i) => { if ((el.querySelector("h2, h3") ?? el).getBoundingClientRect().top <= window.innerHeight * 0.4) current = i; });
      setActive(current);
    };
    const queue = () => { if (!frame) frame = requestAnimationFrame(place); };
    place();
    // A late font can change the 80ch track after this frame's animation
    // callbacks. Update the separate portal before paint. Observing only
    // the article keeps positioning writes out of the resize feedback loop.
    const alignNow = () => {
      if (frame) cancelAnimationFrame(frame);
      place();
    };
    const column = track?.querySelector(":scope > .ss-body");
    const observer = new ResizeObserver(alignNow);
    if (track) observer.observe(track);
    if (column) observer.observe(column);
    document.fonts.addEventListener("loadingdone", alignNow);
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", alignNow);
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", queue);
      window.removeEventListener("resize", queue);
    };
  }, [index]);

  return (
    <>
      <span ref={mark} hidden />
      {index ? createPortal(
        <div className="ss-index">
          <div className="ss-container">
            <nav ref={nav} className="ss-index-nav" aria-label={index.label ?? LABELS.en}>
              {index.label ? <p className="ss-index-label">{index.label}</p> : null}
              <ol className="ss-index-list">
                {index.entries.map((entry, i) => (
                  <li key={entry.id}><a href={`#${entry.id}`} aria-current={i === active ? "location" : undefined}>{entry.title}</a></li>
                ))}
              </ol>
            </nav>
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

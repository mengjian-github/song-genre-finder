"use client";

import { Faq, FaqEntry, Section, Points, inline } from "@/components/Layout";
import type { NativeRouteProps } from "./registry";
import GenreFinderTool from "./GenreFinderTool";
import { SiteFooter, SiteHeader } from "@/components/site/SiteChrome";
import { siteConfig } from "@/lib/site-config";
import { uiStringsFor } from "@/lib/ui-strings";

type Item = string | { title: string; body: string };

export default function HomePage({ content }: NativeRouteProps) {
  const sections = (content.sections ?? []) as {
    id: string;
    title?: string;
    body?: string;
    items?: Item[];
    steps?: Item[];
    table?: { caption?: string; columns: string[]; rows: string[][] };
  }[];
  const faq = ((content.faq ?? []) as { question: string; answer: string }[]).map<FaqEntry>((entry) => ({
    key: entry.question,
    question: entry.question,
    answer: entry.answer,
  }));

  const point = (item: Item, index: number) =>
    typeof item === "string"
      ? { key: `p${index}`, text: inline(item) }
      : { key: `p${index}`, title: inline(item.title), text: inline(item.body) };

  return (
    <>
      <SiteHeader config={siteConfig} />
      <main id="main" className="ss-main">
        <GenreFinderTool ui={uiStringsFor("en")} title={content.h1} intro={content.heroText} />
        <Section
          id="sample-results"
          title="A real sample run, start to finish"
          lead="Measured on this page on December 29, 2026 with the built-in sample button — not a mockup."
        >
          <Points
            items={[
              {
                key: "top-call",
                title: "Top call",
                text: inline(
                  "Electronic / Dance at 16.8% confidence; 118 BPM; energy 71/100."
                ),
              },
              {
                key: "top-five",
                title: "Top five matches (share of match across 11 styles; close scores are uncertain)",
                text: inline(
                  "Electronic / Dance 16.8% · Rock 12.4% · Pop 11.4% · Hip-Hop 10.5% · Reggae 9.4%."
                ),
              },
              {
                key: "evidence",
                title: "Measured evidence shown by the tool",
                text: inline(
                  "\u201cestimated 118 BPM, 89% below 250 Hz, beat correlation 0.74\u201d — the band split behind that 89% is in the technical detail."
                ),
              },
              {
                key: "sections",
                title: "Section estimates",
                text: inline(
                  "At 0:00 and 0:12 the tool reported Electronic / Dance · 118 BPM (71/100 energy) — the style stayed steady rather than changing mid-clip."
                ),
              },
            ]}
          />
          <figure className="ss-figure">
            <details>
            <summary>How to read this — and when a call can mislead</summary>
            <Points
            items={[
              {
                key: "separation",
                title: "Low separation, not a certain label",
                text: inline(
                  "A 16.8% top score with Rock at 12.4% and Pop at 11.4% close behind means the styles overlap — it is not a 16.8%-certain genre label. Check the technical detail and listen before you trust the call."
                ),
              },
              {
                key: "bass",
                title: "Why a bass-heavy loop scores Electronic",
                text: inline(
                  "89% of the energy sits below 250 Hz. That bass weight is what pushes a house loop toward Electronic / Dance, while still leaving room for overlap with the other styles."
                ),
              },
              {
                key: "sections-read",
                title: "Why both section estimates repeat",
                text: inline(
                  "The 0:00 and 0:12 calls are shown together because a short loop does not change arrangement, so its sections repeat. A full song with drops or acoustic bridges can show different section calls."
                ),
              },
              {
                key: "filename",
                title: "The filename is never read",
                text: inline(
                  "The classifier reads audio samples only, never the filename — sample-house-loop-118bpm.wav is just the fixture's name."
                ),
              },
            ]}
          />
            </details>
          </figure>
          </Section>
        {sections.map((section) => (
          <Section key={section.id} id={section.id} title={section.title ? inline(section.title) : undefined} lead={section.body ? inline(section.body) : undefined}>
            {section.table ? (
              <figure className="ss-figure">
                <div className="ss-scroll">
                  <table>
                    <thead>
                      <tr>
                        {section.table.columns.map((column) => (
                          <th key={column} scope="col">{inline(column)}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {section.table.rows.map((row, rowIndex) => (
                        <tr key={rowIndex}>
                          {row.map((cell, cellIndex) =>
                            cellIndex === 0 ? (
                              <th key={cellIndex} scope="row">{inline(cell)}</th>
                            ) : (
                              <td key={cellIndex}>{inline(cell)}</td>
                            ),
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {section.table.caption ? <figcaption>{inline(section.table.caption)}</figcaption> : null}
              </figure>
            ) : null}
            {section.steps?.length ? <Points items={section.steps.map(point)} ordered /> : null}
            {section.items?.length ? <Points items={section.items.map(point)} /> : null}
            {section.id === "why-local" ? <p className="ss-small">Last updated: {content.lastUpdated}</p> : null}
          </Section>
        ))}
        {faq.length ? (
          <Section id="questions" title="Questions">
            <Faq items={faq} />
          </Section>
        ) : null}
        <section className="ss-section ss-band ss-closing ss-lines home-back">
          <div className="ss-container">
            <h2>Analyze another song</h2>
            <p className="ss-lead">Pick a file above and the analysis starts again.</p>
            <div className="ss-closing-action">
              <a className="ss-primary" href="#analyze" data-shipsite-cta data-shipsite-moment="page">
                Analyze a song
              </a>
            </div>
          </div>
        </section>
      </main>
      <SiteFooter config={siteConfig} />
    </>
  );
}

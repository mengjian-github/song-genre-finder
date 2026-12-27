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
        {sections.map((section) => (
          <Section key={section.id} id={section.id} title={section.title ? inline(section.title) : undefined} lead={section.body ? inline(section.body) : undefined}>
            {section.steps?.length ? <Points items={section.steps.map(point)} ordered /> : null}
            {section.items?.length ? <Points items={section.items.map(point)} /> : null}
          </Section>
        ))}
        {faq.length ? (
          <Section id="questions" title="Questions">
            <Faq items={faq} />
          </Section>
        ) : null}
        <p className="ss-small">Last updated: {content.lastUpdated}</p>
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

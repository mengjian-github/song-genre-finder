"use client";

import { Faq, FaqEntry, inline } from "@/components/Layout";
import type { NativeRouteProps } from "./registry";
import GenreFinderTool from "./GenreFinderTool";
import { SiteFooter, SiteHeader } from "@/components/site/SiteChrome";
import { siteConfig } from "@/lib/site-config";
import { uiStringsFor } from "@/lib/ui-strings";

export default function HomePage({ content }: NativeRouteProps) {
  const sections = (content.sections ?? []) as {
    id: string;
    title?: string;
    body?: string;
    items?: (string | { title: string; body: string })[];
    steps?: (string | { title: string; body: string })[];
  }[];
  const faq = ((content.faq ?? []) as { question: string; answer: string }[]).map<FaqEntry>((entry) => ({
    key: entry.question,
    question: entry.question,
    answer: entry.answer,
  }));

  return (
    <>
      <SiteHeader config={siteConfig} />
      <main id="main" className="ss-main">
        <GenreFinderTool ui={uiStringsFor("en")} title={content.h1} intro={content.heroText} />
        <div className="ss-container ss-flow">
          {sections.map((section) => (
            <section key={section.id} id={section.id} className="ss-section home-section">
              {section.title ? <h2>{inline(section.title)}</h2> : null}
              {section.body ? <p className="ss-lead">{inline(section.body)}</p> : null}
              {section.steps?.length ? (
                <ol className="ss-points">
                  {section.steps.map((step, index) => (
                    <li key={index}>
                      <span>
                        {typeof step === "string" ? inline(step) : (<><strong>{step.title}</strong> {inline(step.body)}</>)}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : null}
              {section.items?.length ? (
                <ul className="ss-points">
                  {section.items.map((item, index) => (
                    <li key={index}>
                      <span>
                        {typeof item === "string" ? inline(item) : (<><strong>{item.title}</strong> {inline(item.body)}</>)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ))}
          {faq.length ? (
            <section id="questions" className="ss-section home-section">
              <h2>Questions</h2>
              <Faq items={faq} />
            </section>
          ) : null}
        </div>
        <section className="ss-section ss-band ss-closing home-back">
          <div className="ss-container">
            <h2>Analyze another song</h2>
            <p className="ss-lead">Pick a file above and the analysis starts again.</p>
            <div className="ss-closing-action">
              <a className="ss-btn ss-btn-primary" href="#analyze" data-shipsite-cta data-shipsite-moment="page">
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

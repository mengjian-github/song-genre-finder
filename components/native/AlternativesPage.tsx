import type { ReactNode } from "react";
import type { NativeRouteProps } from "./registry";
import { Cards, Faq, FaqEntry, inline, Section } from "@/components/Layout";
import { SiteFooter, SiteHeader } from "@/components/site/SiteChrome";
import { siteConfig, type Route } from "@/lib/site-config";

type AlternativesSection = {
  id?: string;
  title?: string;
  body?: string;
  items?: { title?: string; body?: string }[];
};

type AlternativesContent = {
  h1?: string;
  heroText?: string;
  eyebrow?: string;
  ctas?: { label: string; href: string; primary?: boolean }[];
  sections?: AlternativesSection[];
  faq?: { question: string; answer: string }[];
};

/** The comparison page: the approved copy's sections in their order, each with its
 *  equal-width gallery of cases, then the page's FAQ. No tool, no sign-in, no price. */
export default function AlternativesPage({ content, route }: NativeRouteProps) {
  const c = content as AlternativesContent;

  const inlineText = (value: unknown): ReactNode =>
    inline((typeof value === "string" ? value : "").trim());

  return (
    <>
      <SiteHeader config={siteConfig} route={route as Route} />
      <main id="main" className="alternatives-page ss-page">
        {/* The page head: eyebrow above the H1 (the other content pages carry no eyebrow, so this one's own
            step keeps it out of the title's way), the title and its one-sentence lead on the content line —
            the same left edge as every Section below — and the two actions under the lead. */}
        {c.eyebrow ? <p className="ss-eyebrow">{inline(c.eyebrow)}</p> : null}
        <div className="ss-head">
          <h1>{c.h1}</h1>
          {c.heroText ? <p className="ss-lead lead">{inline(c.heroText)}</p> : null}
        </div>
        {c.ctas?.length ? (
          <p className="ss-cta">
            {c.ctas.map((cta) => (
              <a key={cta.href} href={cta.href} className={cta.primary ? "ss-btn" : "ss-btn ss-btn-quiet"}>
                {cta.label}
              </a>
            ))}
          </p>
        ) : null}
        {(c.sections ?? []).map((section) => (
          <Section key={section.id} id={section.id} title={section.title}>
            {section.body ? <p>{inline(section.body)}</p> : null}
            {section.items?.length ? (
              <Cards>
                {section.items.map((item) => (
                  <article key={item.title} className="ss-card">
                    <h3 className="ss-card-title">{item.title}</h3>
                    <p>{inline(item.body)}</p>
                  </article>
                ))}
              </Cards>
            ) : null}
          </Section>
        ))}
        {c.faq?.length ? (
          <section className="ss-section" id="questions" aria-labelledby="questions-title">
            <div className="ss-container">
              <div className="ss-head">
                <h2 id="questions-title">Questions</h2>
              </div>
              <Faq items={c.faq.map<FaqEntry>((entry) => ({ key: entry.question, question: entry.question, answer: entry.answer }))} />
            </div>
          </section>
        ) : null}
      </main>
      <SiteFooter config={siteConfig} />
    </>
  );
}

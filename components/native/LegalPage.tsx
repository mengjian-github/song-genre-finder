import type { NativeRouteProps } from "./registry";
import { Faq, FaqEntry, Section, inline } from "@/components/Layout";
import { SiteFooter, SiteHeader } from "@/components/site/SiteChrome";
import { siteConfig } from "@/lib/site-config";

/** A policy document: the approved sections in their order, then the page's FAQ. */
export default function LegalPage({ content }: NativeRouteProps) {
  const sections = (content.sections ?? []) as {
    id?: string;
    title?: string;
    body?: string;
    items?: { title: string; body: string }[];
  }[];
  const faq = ((content.faq ?? []) as { question: string; answer: string }[]).map<FaqEntry>((entry) => ({
    key: entry.question,
    question: entry.question,
    answer: entry.answer,
  }));
  return (
    <>
      <SiteHeader config={siteConfig} />
      <main id="main" className="ss-page">
        <article className="ss-article">
        <h1>{content.h1}</h1>
        {content.heroText ? <p className="ss-lead lead">{inline(content.heroText)}</p> : null}
        {sections.map((section) => (
          <Section key={section.id} id={section.id} title={section.title} className="home-section">
            {section.body ? <p>{inline(section.body)}</p> : null}
            {section.items?.length ? (
                <ul className="ss-points">
                  {section.items.map((item) => (
                    <li key={item.title}>
                      <span>
                        <strong>{item.title}</strong> {inline(item.body)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
          </Section>
        ))}
        {faq.length ? (
          <section className="ss-section home-section" id="questions" aria-labelledby="questions-title">
            <h2 id="questions-title">Questions</h2>
            <Faq items={faq} />
          </section>
        ) : null}
        </article>
      </main>
      <SiteFooter config={siteConfig} />
    </>
  );
}

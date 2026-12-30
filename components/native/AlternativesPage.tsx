import { Fragment, type ReactNode } from "react";
import type { NativeRouteProps } from "./registry";
import { Cards, Faq, FaqEntry, Section, inline } from "@/components/Layout";
import { SiteFooter, SiteHeader } from "@/components/site/SiteChrome";
import { siteConfig } from "@/lib/site-config";
import type { PageCta } from "@/lib/content";

type AlternativeItem = { title: string; body: string };

type AlternativeSection = {
  id: string;
  title: string;
  body?: string;
  items?: AlternativeItem[];
};

/** Renders the frozen copy's markdown links/bold plus inline `code` spans, verbatim. */
function rich(text: string): ReactNode {
  return text.split(/(`[^`]+`)/g).map((part, index) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code key={index}>{part.slice(1, -1)}</code>
    ) : (
      <Fragment key={index}>{inline(part)}</Fragment>
    )
  );
}

const cardSurface = {
  border: "1px solid var(--gf-line, currentColor)",
  borderRadius: "var(--radius-control, 10px)",
  background: "var(--gf-surface, transparent)",
  padding: "var(--space-m-l, 1.25rem)",
} as const;

// Matrix summarising only what the copy itself states about each approach (no prices, no test scores).
const matrixRows = [
  {
    method: "Song-name / catalog lookup",
    input: "Title, artist, release or recording metadata",
    privacy: "Sends a search query; audio file itself is not needed",
    output: "Catalog genre tags for a matched entry, sometimes several or none",
    fit: "Known releases that already exist in searchable catalogs",
  },
  {
    method: "Upload-based classifier",
    input: "Audio file uploaded to a hosted provider",
    privacy: "Audio leaves your device; check upload, retention and account terms",
    output: "Labels whose vocabulary and breadth vary by provider",
    fit: "Uncataloged audio you are allowed to disclose",
  },
  {
    method: "Browser-local analysis (this site)",
    input: "A local audio file on your device",
    privacy: "Decoded and analyzed in your browser; file stays on your device",
    output: "Ranked genre candidates with confidence, BPM, energy and segment evidence",
    fit: "Private, unreleased or missing-tag files you already have",
  },
  {
    method: "Human or community identification",
    input: "A description or a shared excerpt / link",
    privacy: "Anything posted or sent is disclosed to listeners",
    output: "Context, scene knowledge, subgenre nuance or differing opinions",
    fit: "Hybrids and cultural context where disclosure is acceptable",
  },
];

export default function AlternativesPage({ content, route }: NativeRouteProps) {
  const sections = (content.sections ?? []) as AlternativeSection[];
  const ctas = ((content as { ctas?: PageCta[] }).ctas ?? []) as PageCta[];
  const faq = ((content.faq ?? []) as { question: string; answer: string }[]).map<FaqEntry>((entry) => ({
    key: entry.question,
    question: entry.question,
    answer: entry.answer,
  }));
  const lastUpdated =
    (content as { lastUpdated?: string }).lastUpdated ?? route.lastModified ?? undefined;

  const renderMatrix = () => (
    <div className="ss-scroll">
      <table>
        <caption>Comparison of genre-identification approaches (from the workflows described above, not a live benchmark)</caption>
        <thead>
          <tr>
            <th scope="col">Approach</th>
            <th scope="col">Evidence it uses</th>
            <th scope="col">Privacy boundary</th>
            <th scope="col">What it returns</th>
            <th scope="col">When it fits</th>
          </tr>
        </thead>
        <tbody>
          {matrixRows.map((row) => (
            <tr key={row.method}>
              <th scope="row">{row.method}</th>
              <td>{row.input}</td>
              <td>{row.privacy}</td>
              <td>{row.output}</td>
              <td>{row.fit}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <>
      <SiteHeader config={siteConfig} />
      <main id="main" className="ss-page pricing-page">
        <h1 className="text-display">{content.h1}</h1>
        {content.heroText ? <p className="ss-lead lead">{inline(content.heroText)}</p> : null}
        {ctas.length ? (
          <div className="ss-closing-action" style={{ marginTop: "var(--space-m, 1rem)" }}>
            {ctas.map((cta) => (
              <a
                key={cta.href + cta.label}
                className={cta.primary ? "ss-primary" : "ss-secondary"}
                href={cta.href}
              >
                {cta.label}
              </a>
            ))}
          </div>
        ) : null}
        {sections.map((section) => (
          <Section
            key={section.id}
            id={section.id}
            title={section.title}
            className="home-section"
          >
            {section.body
              ? section.body.split(/\n{2,}/).map((paragraph) => (
                  <p key={paragraph.slice(0, 32)}>{rich(paragraph)}</p>
                ))
              : null}
            {section.items?.length ? (
              <Cards>
                {section.items.map((item) => (
                  <article key={item.title} style={cardSurface}>
                    <h3>{item.title}</h3>
                    <p>{rich(item.body)}</p>
                  </article>
                ))}
              </Cards>
            ) : null}
            {section.id === "human-community" ? renderMatrix() : null}
          </Section>
        ))}
        {faq.length ? (
          <section className="ss-section home-section" id="questions" aria-labelledby="questions-title">
            <h2 id="questions-title">Common questions</h2>
            <Faq items={faq} />
          </section>
        ) : null}
        <p className="ss-small" style={{ marginTop: "var(--space-4, 1rem)" }}>
          Last updated: {lastUpdated ? <time dateTime={lastUpdated}>{lastUpdated}</time> : null}
        </p>
      </main>
      <SiteFooter config={siteConfig} />
    </>
  );
}

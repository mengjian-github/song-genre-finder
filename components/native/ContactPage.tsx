import type { NativeRouteProps } from "./registry";
import { Section, inline } from "@/components/Layout";
import { SiteFooter, SiteHeader } from "@/components/site/SiteChrome";
import { siteConfig } from "@/lib/site-config";
import ContactForm from "./ContactForm";

/** The contact page: the form where the eye lands, then what to write about. */
export default function ContactPage({ content }: NativeRouteProps) {
  const sections = (content.sections ?? []) as {
    id?: string;
    title?: string;
    body?: string;
    items?: { title: string; body: string }[];
  }[];
  const lastUpdated = (content as { lastUpdated?: string }).lastUpdated;
  const whatToWrite = sections.find((section) => section.id === "what-to-write");
  const rest = sections.filter((section) => section.id !== "what-to-write");

  return (
    <>
      <SiteHeader config={siteConfig} />
      <main id="main" className="ss-page">
        <h1 className="text-display">{content.h1}</h1>
        <p className="ss-lead lead">{inline(content.heroText)}</p>
        <Section id="write-to-us" title="Write to us" className="home-section">
          <ContactForm submitLabel="Send message" />
        </Section>
        {whatToWrite ? (
          <Section id={whatToWrite.id} title={whatToWrite.title} className="home-section">
            {whatToWrite.body ? <p>{inline(whatToWrite.body)}</p> : null}
            {whatToWrite.items?.length ? (
              <ul className="ss-points">
                  {whatToWrite.items.map((item) => (
                    <li key={item.title}>
                      <span>
                        <strong>{item.title}</strong> {inline(item.body)}
                      </span>
                    </li>
                  ))}
                </ul>
            ) : null}
          </Section>
        ) : null}
        {rest.map((section) => (
          <Section key={section.id} id={section.id} title={section.title} className="home-section">
            {section.body ? <p>{inline(section.body)}</p> : null}
          </Section>
        ))}
        {content.lastUpdated ? <p className="ss-small">Last updated: {content.lastUpdated}</p> : null}
      </main>
      <SiteFooter config={siteConfig} />
    </>
  );
}

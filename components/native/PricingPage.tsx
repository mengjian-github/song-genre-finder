import type { ReactNode } from "react";
import type { NativeRouteProps } from "./registry";
import { Faq, FaqEntry, Plans, PlanCard, Section, inline } from "@/components/Layout";
import { SiteFooter, SiteHeader } from "@/components/site/SiteChrome";
import { siteConfig } from "@/lib/site-config";

type PricingSection = {
  id?: string;
  title?: string;
  body?: string;
  items?: { title: string; body: string }[];
  table?: {
    caption?: string;
    columns?: string[];
    rows?: { cells: string[] }[];
  };
};

/** Plans side by side with a monthly/yearly switch (both sets in the HTML), then the comparison table and the FAQ. */
export default function PricingPage({ content }: NativeRouteProps) {
  const sections = (content.sections ?? []) as PricingSection[];
  const plans = sections.find((section) => section.id === "plans");
  const rest = sections
    .filter((section) => section.id !== "plans")
    .sort((a, b) => {
      const order = ["comparison", "paid-value", "trust"];
      return Math.max(order.indexOf(a.id ?? ""), 0) - Math.max(order.indexOf(b.id ?? ""), 0);
    });
  const faq = ((content.faq ?? []) as { question: string; answer: string }[]).map<FaqEntry>((entry) => ({
    key: entry.question,
    question: entry.question,
    answer: entry.answer,
  }));

  const planCards: { name: string; price: string; period?: string; terms?: string; features: ReactNode[]; billing?: "month" | "year"; featured?: boolean; action?: ReactNode }[] = [
    {
      name: "Free",
      price: "$0",
      period: "always",
      features: ["5 songs a month", "One file at a time", "Full genre ranking with evidence, BPM, energy and section changes", "No account needed to analyze", "One result downloads as CSV at a time"],
    },
    {
      name: "Pro",
      price: "$4.5",
      period: "first month, then $9/mo",
      terms: "~~$9/mo~~ for new customers",
      features: ["No more waiting on one song at a time: drop a whole batch, walk away, and come back to every result as a finished CSV", <small className="ss-smallprint">150 songs a month · up to 10 files per run · CSV export of every result</small>],
      billing: "month",
      featured: true,
      action: <a className="ss-button" href="/api/pay/checkout?plan=pro" data-shipsite-checkout data-product="pro">Get Pro</a>,
    },
    {
      name: "Studio",
      price: "$10",
      period: "first month, then $20/mo",
      terms: "~~$20/mo~~ for new customers, then $20/mo from the second month",
      features: ["Tag a whole catalog in one sitting: the batch runs on its own while you review the first results, and your whole team works in one workspace", <small className="ss-smallprint">600 songs a month · up to 50 files per run · CSV export · 3 team seats</small>],
      billing: "month",
      action: <a className="ss-button" href="/api/pay/checkout?plan=studio" data-shipsite-checkout data-product="studio">Get Studio</a>,
    },
    {
      name: "Pro yearly",
      price: "$7.50",
      period: "per month",
      terms: "billed $90 yearly — 17% under twelve months of monthly billing; a new customer's first year instead costs $103.50 with the $4.50 intro month",
      features: ["Everything Pro — every result as CSV — all year, at about $1.25 a week"],
      billing: "year",
      action: <a className="ss-button" href="/api/pay/checkout?plan=pro-annual" data-shipsite-checkout data-product="pro-annual">Get Pro yearly</a>,
    },
    {
      name: "Studio yearly",
      price: "$16.50",
      period: "per month",
      terms: "billed $198 yearly — 18% under twelve months at the regular $20/mo ($240); a new customer's first year instead costs $230 with the $10 intro month",
      features: ["Everything Studio — 50-file runs, team seats, every result as CSV — all year at the lower rate"],
      billing: "year",
      action: <a className="ss-button" href="/api/pay/checkout?plan=studio-annual" data-shipsite-checkout data-product="studio-annual">Get Studio yearly</a>,
    },
    {
      name: "14-Day Pass",
      price: "$7",
      period: "once",
      features: ["One project-size burst of analysis without signing up for anything: a whole batch now, and the pass simply ends", <small className="ss-smallprint">60 songs in 14 days · CSV export</small>],
      action: <a className="ss-button" href="/api/pay/checkout?plan=pass-14" data-shipsite-checkout data-product="pass-14">Buy 14-Day Pass</a>,
    },
    {
      name: "50 Songs",
      price: "$10",
      period: "once",
      features: ["A batch of 50 analyses ready when you are — use them today or next year, nothing renews and nothing expires", <small className="ss-smallprint">50 songs that never expire · CSV export</small>],
      action: <a className="ss-button" href="/api/pay/checkout?plan=pack-50" data-shipsite-checkout data-product="pack-50">Buy 50 Songs</a>,
    },
  ];

  return (
    <>
      <SiteHeader config={siteConfig} />
      <main id="main" className="ss-page pricing-page">
        <h1 className="text-display">{content.h1}</h1>
        <p className="ss-lead lead">{inline(content.heroText)}</p>
        {plans ? (
          <Section
            id={plans.id}
            title={plans.title}
            className="home-section"
            aside={
              <table>
                <caption>Paid plans at a glance</caption>
                <tbody>
                  <tr><th scope="row">Songs a month</th><td>150–600</td></tr>
                  <tr><th scope="row">Files per run</th><td>10–50</td></tr>
                  <tr><th scope="row">CSV export</th><td>every result</td></tr>
                  <tr><th scope="row">Team seats</th><td>up to 3</td></tr>
                </tbody>
              </table>
            }
          >
            {plans.body ? <p>{inline(plans.body)}</p> : null}
          </Section>
        ) : null}
        {plans ? (
          <Section className="home-section">
            <Plans
              periods={{ month: "Monthly", year: "Yearly", label: "Billing period" }}
              defaultPeriod="month"
            >
              {planCards.map((plan) => (
                <PlanCard
                  key={plan.name}
                  name={plan.name}
                  price={plan.price}
                  period={plan.period}
                  terms={plan.terms}
                  features={plan.features}
                  billing={plan.billing}
                  featured={plan.featured}
                  action={plan.action}
                />
              ))}
            </Plans>
            <p className="ss-smallprint" role="note">
              Checkout is hosted by Stripe: review the exact amount before you pay. To change or cancel a subscription, use{" "}
              <a href="/api/pay/portal" data-shipsite-billing-portal="true">Manage or cancel your subscription</a>{" "}
              here (it opens the billing portal and asks you to sign in first if needed), or Manage billing in your account menu. The free analysis in your browser stays exactly as it is.
            </p>
          </Section>
        ) : null}
        {rest.map((section) => (
          <Section
            key={section.id}
            id={section.id}
            title={section.title}
            className="home-section"
            aside={
              section.id === "paid-value" ? (
                <table>
                  <caption>Free output vs paid plans</caption>
                  <tbody>
                    <tr><th scope="row">CSV format</th><td>identical</td></tr>
                    <tr><th scope="row">Songs a month</th><td>5 vs 150–600</td></tr>
                    <tr><th scope="row">Files per run</th><td>1 vs 10–50</td></tr>
                  </tbody>
                </table>
              ) : undefined
            }
          >
            {section.body ? <p>{inline(section.body)}</p> : null}
            {section.table ? (
              <div className="ss-scroll">
                <table>
                  <caption>{section.table.caption}</caption>
                  <thead>
                    <tr>
                      <th scope="col" style={{ whiteSpace: "nowrap" }}>What changes</th>
                      {(section.table.columns ?? []).map((column) => (
                        <th key={column} scope="col">{column}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(section.table.rows ?? []).map((row) => (
                      <tr key={row.cells[0]}>
                        <th scope="row">{row.cells[0]}</th>
                        {row.cells.slice(1).map((cell, index) => (
                          <td key={index}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </Section>
        ))}
        {faq.length ? (
          <section className="ss-section home-section" id="questions" aria-labelledby="questions-title">
            <h2 id="questions-title">Pricing questions</h2>
            <Faq items={faq} />
          </section>
        ) : null}
        <p className="ss-small" style={{ marginTop: "var(--space-4)" }}>Last updated: {content.lastUpdated}</p>
        <p style={{ marginTop: "var(--space-4)" }}>Choosing between lookup, hosted and local tools? Read our <a href="/song-genre-finder-alternatives/">song genre finder alternatives</a> comparison to see which approach fits your track.</p>
      </main>
      <SiteFooter config={siteConfig} />
    </>
  );
}

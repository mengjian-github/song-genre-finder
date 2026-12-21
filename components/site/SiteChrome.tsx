import { Header, Footer, Brand } from "../Layout";
import { AccountArea } from "../AccountArea";
import { siteConfig } from "@/lib/site-config";
import { uiStringsFor } from "@/lib/ui-strings";

const ui = uiStringsFor(siteConfig.language ?? "en");

function NavLink({ label, href, here }: { label: string; href: string; here?: string }) {
  const current = here === href || (href !== "/" && Boolean(here) && (here ?? "").startsWith(href));
  return (
    <a href={href} aria-current={current ? "page" : undefined}>{label}</a>
  );
}

/** The site's header row: skip link, brand, grouped nav links, account at the right end; every inner page in the footer. */
export function SiteHeader({ path }: { path?: string }) {
  const nav = siteConfig.nav ?? [];
  const main = nav.slice(0, 4);
  return (
    <>
      <a className="ss-skip" href="#tool">{ui.skipToTool}</a>
      <Header
        brand={<Brand name={siteConfig.brandName ?? siteConfig.title} logo={
          siteConfig.brandLogo ? <img src={siteConfig.brandLogo} alt="" width={28} height={28} /> : undefined
        } />}
        links={main.map((item) => <NavLink key={item.href} label={item.label} href={item.href} here={path} />)}
        actions={<AccountArea />}
        menuLabel={ui.headerMenuLabel}
      />
    </>
  );
}

/** The site's footer: one column per group (every published page is in one), then the small print. */
export function SiteFooter() {
  return (
    <Footer smallprint={
      <>
        <p>{siteConfig.footerNote}</p>
        <nav aria-label={ui.footerHeading} className="ss-footer-legal">
          {(siteConfig.footerGroups ?? [])
            .filter((group) => /legal/i.test(group.title))
            .flatMap((group) => group.links)
            .map((item) => <a key={item.href} href={item.href}>{item.label}</a>)}
        </nav>
      </>
    }>
      {(siteConfig.footerGroups ?? []).map((group) => (
        <section key={group.title}>
          <h2>{group.title}</h2>
          <ul>
            {group.links.map((item) => (
              <li key={item.href}><a href={item.href}>{item.label}</a></li>
            ))}
          </ul>
        </section>
      ))}
    </Footer>
  );
}

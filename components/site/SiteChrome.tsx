"use client";

import { Header, Footer, Brand } from "../Layout";
import { AccountArea } from "@/components/AccountArea";
import { siteConfig, type SiteConfig } from "@/lib/site-config";
import { uiStringsFor } from "@/lib/ui-strings";
import { usePathname } from "next/navigation";

const ui = uiStringsFor(siteConfig.language ?? "en");

function NavLink({ label, href, here }: { label: string; href: string; here?: string }) {
  const current = here === href || (href !== "/" && Boolean(here) && (here ?? "").startsWith(href));
  return (
    <a href={href} aria-current={current ? "page" : undefined}>{label}</a>
  );
}

/** The site's header row: skip link, brand (logo painted when the config sets one), the whole config.nav
 * grouped together, and the account area (Sign in with Google / account menu) at the right end. */
export function SiteHeader({ config, currentPath }: { config: SiteConfig; currentPath?: string }) {
  const pathname = usePathname();
  const here = currentPath ?? pathname ?? "/";
  const logo = config.brandLogo
    ? <img className="brand-logo" src={config.brandLogo} alt="" width={28} height={28} />
    : undefined;
  return (
    <>
      <a className="ss-skip" href="#tool">{ui.skipToTool}</a>
      <Header
        brand={<Brand name={config.brandName ?? config.title} logo={logo} />}
        links={config.nav.map((item) => <NavLink key={item.href} label={item.label} href={item.href} here={here} />)}
        actions={<AccountArea />}
        menuLabel={ui.headerMenuLabel}
      />
    </>
  );
}

/** The site's footer: one column per group of config.footerGroups (every published page is in one), then the small print. */
export function SiteFooter({ config }: { config: SiteConfig }) {
  return (
    <Footer smallprint={
      <>
        <p>{config.footerNote}</p>
        <nav aria-label={ui.footerHeading} className="ss-footer-legal">
          {(config.footerGroups ?? [])
            .filter((group) => /legal/i.test(group.title))
            .flatMap((group) => group.links)
            .map((item) => <a key={item.href} href={item.href}>{item.label}</a>)}
        </nav>
      </>
    }>
      {(config.footerGroups ?? []).map((group) => (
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

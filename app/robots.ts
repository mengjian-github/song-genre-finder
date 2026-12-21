import type { MetadataRoute } from "next";
import { siteOrigin } from "../lib/site-config";

export const dynamic = "force-static";

// /api/ is the Worker's routes, never a page: a crawler that followed a buy link
// to /api/pay/checkout opened a real payment session and a checkout_started row
// (BPM Finder, 2026-12-10).
export default function robots(): MetadataRoute.Robots {
  const origin = siteOrigin();
  return { rules: { userAgent: "*", allow: "/", disallow: "/api/" }, sitemap: `${origin}/sitemap.xml`, host: origin };
}

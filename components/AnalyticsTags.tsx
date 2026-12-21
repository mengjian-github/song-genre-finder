"use client";

// The owner's analytics tags, rendered from lib/site-config.json's
// `analyticsTags` (Shipsite keeps that block current). This component renders
// nothing: on a production build only, a useEffect appends each configured
// tag's script to <head>, with each vendor's bootstrap written as ordinary
// JavaScript. Preview and local builds never append anything, so no
// measurement is collected from a non-production origin.
import { useEffect } from "react";
import { siteConfig } from "@/lib/site-config";

type AnalyticsTags = {
  clarity?: string;
  gtm?: string;
  ga4?: string;
  cloudflare?: string;
  plausible?: { src?: string; domain?: string };
};

/** Clarity's vendor shim: calls before the tag loads queue on `q`. */
type ClarityFn = ((...args: unknown[]) => void) & { q?: unknown[][] };

function isProductionBuild(): boolean {
  return process.env.NEXT_PUBLIC_BUILD_ENV === "production";
}

/** Append one script unless a script with the same src is already in <head>
 * (a re-render or an existing tag must never double-count a page view). */
function appendOnce(src: string, configure?: (el: HTMLScriptElement) => void) {
  if (document.querySelector(`script[src="${src}"]`)) return;
  const el = document.createElement("script");
  el.src = src;
  el.async = true;
  configure?.(el);
  document.head.appendChild(el);
}

export function AnalyticsTags() {
  useEffect(() => {
    if (!isProductionBuild()) return;

    const tags = (siteConfig as { analyticsTags?: AnalyticsTags }).analyticsTags;
    if (!tags) return;

    // GA4: the dataLayer queue and gtag stub must exist before the library
    // loads, so the bootstrap runs as ordinary code, never as script text.
    if (tags.ga4) {
      const w = window as unknown as {
        dataLayer?: unknown[];
        gtag?: (...args: unknown[]) => void;
      };
      w.dataLayer = w.dataLayer || [];
      w.gtag = function () {
        // eslint-disable-next-line prefer-rest-params
        w.dataLayer!.push(arguments);
      };
      (w.gtag as unknown as { (...args: unknown[]): void })("js", new Date());
      (w.gtag as unknown as { (...args: unknown[]): void })("config", tags.ga4);
      appendOnce(
        `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(tags.ga4)}`
      );
    }

    // Microsoft Clarity: the queue lives on the function object itself, so
    // the bootstrap runs as ordinary code before the tag script loads.
    if (tags.clarity) {
      const w = window as unknown as { clarity?: ClarityFn };
      if (!w.clarity) {
        const queue: unknown[][] = [];
        const fn = ((...args: unknown[]) => {
          queue.push(args);
        }) as ClarityFn;
        fn.q = queue;
        w.clarity = fn;
      }
      appendOnce(`https://www.clarity.ms/tag/${encodeURIComponent(tags.clarity)}`);
    }

    // Google Tag Manager: dataLayer bootstrap, then gtm.js.
    if (tags.gtm) {
      const w = window as unknown as { dataLayer?: unknown[] };
      w.dataLayer = w.dataLayer || [];
      w.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
      appendOnce(
        `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(tags.gtm)}`
      );
    }

    // Cloudflare Web Analytics: the beacon token rides on the script element.
    if (tags.cloudflare) {
      const token = tags.cloudflare;
      appendOnce("https://static.cloudflareinsights.com/beacon.min.js", (el) => {
        el.setAttribute("data-cf-beacon", JSON.stringify({ token }));
      });
    }

    // Plausible: src and domain both come from the config; an insecure or
    // malformed src is skipped rather than loaded.
    const plausible = tags.plausible;
    if (plausible?.src) {
      let ok = false;
      try {
        ok = new URL(plausible.src).protocol === "https:";
      } catch {
        ok = false;
      }
      if (ok) {
        appendOnce(plausible.src, (el) => {
          if (plausible.domain) el.setAttribute("data-domain", plausible.domain);
        });
      }
    }
  }, []);

  return null;
}

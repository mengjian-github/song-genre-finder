import type { ComponentType } from "react";

import type { Route, SiteConfig } from "../../lib/site-config";

import type { PageContent } from "../../lib/content";

import HomePage from "./HomePage";
import ContactPage from "./ContactPage";
import LegalPage from "./LegalPage";
import HowItWorksPage from "./HowItWorksPage";
import PricingPage from "./PricingPage";

// AUTO-COMPOSED by the per-route native authoring pass — entries are
// merged per route from each accepted patch; hand edits are overwritten.
// An unregistered route renders the deterministic composition.

export type NativeRouteProps = {
  route: Route;
  content: PageContent;
  config: SiteConfig;
};

export const nativeRoutes: Record<string, ComponentType<NativeRouteProps>> = {
  "/": HomePage,
  "/contact/": ContactPage,
  "/cookies/": LegalPage,
  "/how-it-works/": HowItWorksPage,
  "/pricing/": PricingPage,
  "/privacy/": LegalPage,
  "/refund/": LegalPage,
  "/terms/": LegalPage,
};


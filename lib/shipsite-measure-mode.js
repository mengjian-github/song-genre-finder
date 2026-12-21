// The site's measurement mode, runtimePrivacy.analytics in lib/site-config.json (platform-owned, part of the
// measurement kit: rewritten on every build). Plain JavaScript beside its declaration so the kit reads the site's
// own config without a type for it: "aggregate" (the default), "session" (only after the visitor agrees) or "none".
import siteConfig from "./site-config.json";

// Match shared/runtime-privacy.ts. An incomplete opt-in configuration
// cannot enable identifiers, even if a page calls allowMeasurement().
const policy = siteConfig?.runtimePrivacy;
const measurementMode = policy?.analytics === "none" ? "none"
  : policy?.analytics === "session" && policy.requiresConsent === true ? "session" : "aggregate";
export default measurementMode;
export const firstPartyOnly = siteConfig?.firstPartyOnly === true;

// The config bridge exposes only server tool IDs. File checks are independent of analytics consent.
export const serverFileTools = (Array.isArray(siteConfig?.toolSpecs) ? siteConfig.toolSpecs : [])
  .filter(spec => spec?.execution === "server" && typeof spec.id === "string" && spec.inputs?.some?.(input => input?.kind === "file"))
  .map(spec => spec.id);

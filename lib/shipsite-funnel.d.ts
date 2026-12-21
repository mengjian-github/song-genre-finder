// The selling funnel's one delegate (lib/shipsite-funnel.js, platform-owned: the build writes it from
// shared/selling-funnel.ts FUNNEL_RUNTIME_SOURCE every time). It reports paywall_shown and cta_click from the
// data-shipsite-paywall / data-shipsite-cta marks; the first install on a page wins.
export declare const eventAliases: Readonly<Record<string, string>>;
export declare function installShipsiteFunnel(track: (name: string, props: Record<string, string | number | boolean>) => void, mayReport?: () => boolean): unknown;

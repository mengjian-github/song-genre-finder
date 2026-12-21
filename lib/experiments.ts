// Split tests in the browser (Shipsite's starter; the site's engineer owns it once it is in the tree).
//
// The conversion agent writes each test into lib/site-config.json "conversion".experiments: an id, the funnel step,
// variants (the first is "control", the site as it is; each other one a patch of the block's parameters and
// presentation), weights that add up to 100, and the times it starts and ends. This file:
//   - keeps one random seed in localStorage "shipsite_ab" (16 hex characters; never sent, never derived from the
//     browser or the address), none when the measurement mode is "none";
//   - assigns each live test by hash32(seed + ":" + id) % total weight, so the same browser sees the same version;
//   - gives the conversion block with the visitor's variants applied (conversionWithVariants);
//   - shows the assigned markup of data-experiment="<id>" data-variant="<key>" elements and hides the others;
//   - gives the tag every event carries as props.variant ("<id>:<key>" joined by ",").
// Shipsite reads each variant's funnel step from those events and keeps the winner or rolls it back on its own.

export type ExperimentVariant = { key: string; weight: number; patch?: { parameters?: Record<string, unknown>; presentation?: Record<string, unknown> } };
export type SplitTest = { id: string; step: string; variants: ExperimentVariant[]; started: string; ends: string };
export type Assignments = Record<string, string>;

const SEED_KEY = "shipsite_ab";
const SEED = /^[0-9a-f]{16}$/;
let memorySeed: string | null = null;

const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** FNV-1a, 32-bit (the same function Shipsite's readout documents). */
export function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** The variant a seed gets in a test, by weight in list order. */
export function assignVariant(seed: string, test: Pick<SplitTest, "id" | "variants">): string {
  const total = test.variants.reduce((sum, item) => sum + Math.max(0, item.weight), 0);
  if (!total) return "control";
  const point = hash32(`${seed}:${test.id}`) % total;
  let edge = 0;
  for (const variant of test.variants) {
    edge += Math.max(0, variant.weight);
    if (point < edge) return variant.key;
  }
  return test.variants[test.variants.length - 1]?.key ?? "control";
}

function randomSeed(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** This browser's seed: kept in localStorage, or for this page only when storage is closed. Null in measurement mode "none". */
export function experimentSeed(mode: string | null | undefined): string | null {
  if (mode === "none" || typeof window === "undefined") return null;
  try {
    const kept = window.localStorage.getItem(SEED_KEY);
    if (kept && SEED.test(kept)) return kept;
    const fresh = randomSeed();
    window.localStorage.setItem(SEED_KEY, fresh);
    return fresh;
  } catch {
    memorySeed ??= randomSeed();
    return memorySeed;
  }
}

function testsOf(block: unknown): SplitTest[] {
  const list = plain(block) && Array.isArray(block.experiments) ? block.experiments : [];
  return list.filter((test): test is SplitTest => plain(test) && typeof test.id === "string" && Array.isArray(test.variants));
}

/** The tests of a conversion block that run at `now`: past its end a test assigns no one, so every visitor sees the control. */
export function liveTests(block: unknown, now = new Date()): SplitTest[] {
  return testsOf(block).filter((test) => now.getTime() >= Date.parse(String(test.started)) && now.getTime() < Date.parse(String(test.ends)));
}

/** Each live test's variant for this seed; none without a seed. */
export function experimentAssignments(block: unknown, seed: string | null, now = new Date()): Assignments {
  if (!seed) return {};
  return Object.fromEntries(liveTests(block, now).map((test) => [test.id, assignVariant(seed, test)]));
}

/** The conversion block as this visitor sees it: each assigned variant's patch over parameters and presentation. */
export function conversionWithVariants<T>(block: T, assignments: Assignments): T {
  if (!plain(block)) return block;
  let next: Record<string, unknown> = { ...block };
  // Only tests the visitor was assigned to (live ones) carry a key in assignments.
  for (const test of testsOf(block)) {
    const key = assignments[test.id];
    const patch = key ? test.variants.find((variant) => variant.key === key)?.patch : undefined;
    if (!patch) continue;
    if (plain(patch.parameters)) next = { ...next, parameters: { ...(plain(next.parameters) ? next.parameters : {}), ...patch.parameters } };
    if (plain(patch.presentation)) next = { ...next, presentation: { ...(plain(next.presentation) ? next.presentation : {}), ...patch.presentation } };
  }
  return next as T;
}

/** props.variant for every event: "<id>:<key>" joined by ",", in id order; "" when the visitor is in no test. */
export function experimentVariantTag(assignments: Assignments): string {
  return Object.keys(assignments).sort().map((id) => `${id}:${assignments[id]}`).join(",");
}

/** Shows each assigned data-variant element of a test and hides the others; tests the visitor is not in keep the control. */
export function applyExperimentAttributes(root: ParentNode, assignments: Assignments): void {
  root.querySelectorAll<HTMLElement>("[data-experiment][data-variant]").forEach((element) => {
    const assigned = assignments[element.dataset.experiment ?? ""] ?? "control";
    element.hidden = element.dataset.variant !== assigned;
  });
}

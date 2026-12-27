// The words the site's own code writes, in every language the site serves.
//
// Page copy lives in content/*.json. Everything else a visitor reads comes
// from here: a tool's labels, buttons, placeholders, progress and result
// states, error messages and their fixes, aria-labels, the header's and the
// footer's own words. A component never writes a sentence inline.
//
// How a page uses it: the page (a server component) knows its language
// (the resolved locale's code, or siteConfig.language) and passes
// `uiStringsFor(language)` to its "use client" tool as a prop; the tool
// renders `t.someKey`. This module imports nothing, so a client component
// that does import it ships only these strings, never lib/site-config.json.
// A new language is then a data change: add its entry below and its pages
// under /{code}/, and no component changes.

/** Every string the site's code uses, in the primary language. */
const primary = {
  skipToTool: "Skip to the genre finder",
  toolTitle: "Find the genre of a song",
  chooseFile: "Choose an audio file",
  chooseFileHint: "MP3, WAV, M4A or another format your browser can play. Nothing leaves your device.",
  chooseFileAria: "Choose an audio file to analyze. It is decoded on your device and never sent anywhere.",
  dropHere: "Drop a song here",
  dragOver: "Drop the file to analyze it",
  sampleButton: "Try a sample",
  analyzeButton: "Find the genre",
  analyzeNotReady: "Choose an audio file first",
  workingDecoding: "Decoding audio (stays on this device)…",
  workingFrames: "Listening to frames across the track…",
  workingTempo: "Measuring tempo and energy…",
  workingClassify: "Scoring genres from the evidence…",
  progressLabel: "Analysis progress",
  resultHeading: "Genre ranking",
  resultCopy: "Copy result as text",
  resultDownload: "Download CSV",
  resultCleared: "Result copied to the clipboard",
  anotherFile: "Analyze another song",
  privacyLine: "Audio never leaves the device.",
  errorDecode: "This file could not be decoded as audio (error: {reason}). Try a common format such as MP3 or WAV.",
  errorInsufficient: "There is too little musical variation to rank this audio. Try a longer passage with changing notes and rhythm.",
  scoreBasis: "Confidence shows each profile’s share of the match across 11 styles. Close scores are uncertain. A dash means the beat was unclear.",
  errorSilent: "This audio is silent or contains no audible sound, so a genre ranking is not possible.",
  errorEmpty: "The file has no audio data, so genres cannot be scored.",
  errorGeneric: "Something went wrong while analyzing (error: {reason}). Your file is still chosen — try again.",
  topGenreLabel: "Top call",
  confidenceLabel: "confidence",
  bpmLabel: "BPM",
  durationLabel: "Duration",
  energyLabel: "Energy",
  sectionsLabel: "Section changes",
  evidenceLabel: "Evidence",
  noSections: "No section had enough evidence for a separate estimate.",
  copyAria: "Copy the result as text",
  downloadAria: "Download the result as a CSV file",
  retryButton: "Choose another file",
  rankingTitle: "Top five matches",
  evidenceTitle: "Measured features",
  sectionsTitle: "Section estimates",
  detailSummary: "Technical detail",
  downloadCsv: "Download CSV",
  copiedLabel: "Copied",
  feedbackInvite: "Was this call right for your song?",
  frameLabel: "The genre finder",
  previewHint: "Play the file to check it is the right one.",
  feedbackLink: "Tell us on the contact page",
  previewDone: "Played. Press Find the genre when you are ready.",
  headerMenuLabel: "Menu",
  headerNavLabel: "Site navigation",
  footerHeading: "Song Genre Finder",
} satisfies Record<string, string>;

export type UiStringKey = keyof typeof primary;
export type UiStrings = Record<UiStringKey, string>;

/** Each secondary language, keyed by its locale code ("es", "pt"). Written
 * for that market, not translated word for word: its examples, units and
 * genres are the ones its visitors know. A key left out shows the primary
 * text, which QA reports on that locale's pages. */
const translations: Record<string, Partial<UiStrings>> = {
};

/** The strings of one language, the primary text filling any key it lacks. */
export function uiStringsFor(language: string): UiStrings {
  const code = (language || "").trim().toLowerCase();
  const own = translations[code] ?? translations[code.split("-")[0]] ?? {};
  return { ...primary, ...own } as UiStrings;
}

/** Fill "{name}" slots: formatMessage(t.toolErrorTooLarge, { limit: "50 MB" }). */
export function formatMessage(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (slot, name: string) => (name in values ? String(values[name]) : slot));
}

/** A number as this language writes it (1,234.5 or 1.234,5). */
export function formatNumber(value: number, language: string, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(language || "en", options).format(value);
}

/** A price in its own currency, as this language writes it (R$ 29,90, 9,99 €). */
export function formatPrice(amount: number, currency: string, language: string): string {
  return new Intl.NumberFormat(language || "en", { style: "currency", currency }).format(amount);
}

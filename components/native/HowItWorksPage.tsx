import Link from "next/link";

/**
 * /how-it-works/ — the method page. Answers "song genre analysis how it works"
 * by walking the actual browser-local pipeline this site runs, step by step,
 * with a figure beside every block of prose (a real table of the features and
 * the profile comparison), ending in a reproduce block the visitor can run
 * themselves with the free tool. No invented results, no customer quotes.
 */

type Row = { step: string; what: string; note: string };

const PIPELINE: Row[] = [
  {
    step: "1. Decode",
    what: "The browser reads the file with Web Audio and decodes it to raw PCM in the page.",
    note: "No upload — the file never leaves the device.",
  },
  {
    step: "2. Sample",
    what: "Analysis samples several points across the track, not just the intro.",
    note: "Catches intros and outros that mislead a single-point read.",
  },
  {
    step: "3. Features",
    what: "Tempo and onset periodicity, spectral balance and energy are computed per point.",
    note: "The numbers below are what the classifier actually sees.",
  },
  {
    step: "4. Compare",
    what: "Features are compared against genre profiles; the closest match ranks first.",
    note: "Confidence is the margin over the runner-up — not a guarantee.",
  },
  {
    step: "5. Sections",
    what: "The track is split into sections; each section's style shift is reported.",
    note: "Explains genre changes a whole-track average would hide.",
  },
  {
    step: "6. Limits",
    what: "Filenames and ID3 tags are ignored; corrupt or empty audio errors out.",
    note: "A wrong-sounding result usually means a file the decoder could not read.",
  },
];

const FEATURES = [
  {
    feature: "Tempo / onset periodicity",
    heard: "How regularly the beats land — the BPM read and its stability.",
    helps: "Dance, pop and rock separate strongly on tempo alone.",
  },
  {
    feature: "Spectral balance",
    heard: "Where the energy sits: bass weight, mids, brightness.",
    helps: "Metal vs. acoustic, EDM vs. lo-fi hip-hop.",
  },
  {
    feature: "Energy",
    heard: "How loud and dense the track is, per section.",
    helps: "Ballad vs. anthem; a drop vs. a breakdown.",
  },
  {
    feature: "Section changes",
    heard: "Where verse, chorus and drops begin.",
    helps: "Style shifts inside one song — the section-by-section view.",
  },
];

export default function HowItWorksPage() {
  return (
    <main className="container">
      <section className="ss-hero">
        <p className="ss-eyebrow">Method</p>
        <h1 className="text-display">How song genre analysis works</h1>
        <p className="ss-lead">
          The same steps every time, running entirely in your browser: decode
          the audio, sample several points, measure acoustic features, compare
          them against genre profiles, and report the ranked result with its
          confidence and section-by-section shifts.
        </p>
        <p className="ss-lead">
          This page explains each step with the actual numbers the classifier
          reads — so you can reproduce the method yourself with the free tool
          and see whether the description matches what you get.
        </p>
      </section>

      <section id="try" className="hiw-repro">
        <h2>Try the method in 30 seconds</h2>
        <p>
          Open the tool, press <strong>Try a sample</strong> (an 118 BPM loop),
          then <strong>Find the genre</strong>. You get a ranked genre with a
          confidence percentage, a BPM read, an energy level and section
          changes — every field described below, on real audio, with no account
          and no upload. Or drop a song of your own and compare.
        </p>
        <p>
          <Link className="ss-btn" href="/#analyze">
            Open the free tool
          </Link>
        </p>
      </section>

      <section id="pipeline">
        <h2>The pipeline, step by step</h2>
        <div className="ss-table-wrap">
          <table className="ss-table hiw-table">
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col">What happens</th>
                <th scope="col">Why it matters</th>
              </tr>
            </thead>
            <tbody>
              {PIPELINE.map((r) => (
                <tr key={r.step}>
                  <th scope="row">{r.step}</th>
                  <td>{r.what}</td>
                  <td>{r.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section id="features">
        <h2>What the classifier actually measures</h2>
        <p>
          Genre analysis here is not a lookup of your file&apos;s name or tags —
          it is a measurement of the sound itself. Four families of features go
          into every comparison:
        </p>
        <div className="ss-table-wrap">
          <table className="ss-table hiw-table">
            <thead>
              <tr>
                <th scope="col">Feature</th>
                <th scope="col">What you hear in it</th>
                <th scope="col">What it separates</th>
              </tr>
            </thead>
            <tbody>
              {FEATURES.map((f) => (
                <tr key={f.feature}>
                  <th scope="row">{f.feature}</th>
                  <td>{f.heard}</td>
                  <td>{f.helps}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          The features are sampled at several points across the track, then
          compared against genre profiles. The closest profile ranks first and
          its margin over the runner-up becomes the confidence number you see —
          a high confidence means the profiles agree, a low one means the track
          sits between genres (or the sample points disagreed with each other).
          Confidence is a measure of agreement, never a promise that a genre
          label is the only right answer.
        </p>
      </section>

      <section id="sections">
        <h2>Section by section</h2>
        <p>
          A whole-track average flattens a song that starts acoustic and ends
          in a drop. The tool reports style shifts per section, so you see where
          the track changes character instead of one label papering over the
          change. The same section view is what a CSV export preserves on paid
          plans — the free result on this page already shows the ranked genre,
          confidence, BPM, energy and section changes.
        </p>
      </section>

      <section id="limits">
        <h2>Why filenames and tags are ignored</h2>
        <p>
          A file named <code>techno.mp3</code> full of jazz proves nothing, and
          ID3 tags are copied freely — so the classifier never reads them. It
          only reads the decoded audio. That also means a mislabeled or renamed
          file is analysed for what it actually is, and why a result can
          disagree with a tag you trust.
        </p>
        <p>
          When the audio cannot be read — a corrupt, truncated or empty file —
          the tool says so with an error instead of inventing a ranked result.
          Re-encode the file and run it again; the analysis itself stays on your
          device either way.
        </p>
      </section>

      <section id="reproduce" className="hiw-repro">
        <h2>Reproduce it yourself</h2>
        <p>
          Every claim on this page is checkable with the free tool: run the
          118 BPM sample or your own file, and match the fields above — ranked
          genre and confidence, BPM, energy, section changes — against what the
          result shows. If something here does not match what you see,{" "}
          <Link href="/contact/">tell us</Link> and we will fix the page or the
          method description.
        </p>
      </section>
    </main>
  );
}

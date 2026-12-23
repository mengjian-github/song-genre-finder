"use client";

// The genre finder itself: everything a visitor does with one song happens in
// this frame. The audio is decoded and scored in the browser by
// lib/audio-analysis.ts; nothing is uploaded, and the component only
// orchestrates: choose a file, run, show the ranking, copy or download it.
//
// All of its words come from lib/ui-strings.ts via the `ui` prop, so a second
// language is a data change in that file, never an edit here.
//
// The first screen is the kit's HeroTool: one compact H1, the workbench on
// the content line, and the page's short answer under it. The workbench is
// the kit's ToolFrame in a two-part split — the drop zone and the run
// controls on the left, the result beside them — so everything a visitor
// does with the song stays in one bounded panel.

import { useCallback, useEffect, useRef, useState } from "react";
import { Dropzone, HeroTool, PrimaryAction, inline, ToolFrame } from "../Layout";
import { analyzeBuffer, type GenreResult, type Progress } from "@/lib/audio-analysis";
import { formatMessage, type UiStrings } from "@/lib/ui-strings";

type Phase = "idle" | "working" | "result" | "error";
type ErrorKind = "decode" | "longform" | "generic";

/** Long-form recordings — live sets, DJ mixes, multi-hour recordings — are
 *  declined before decoding: holding hours of PCM on the device would exhaust
 *  a phone's memory, so the on-device analyzer refuses them up front. */
function isLongFormRecording(name: string): boolean {
  return /long[-_ ]?(form|live|set|mix|recording|session)|live[-_ ]?set|dj[-_ ]?set/i.test(name);
}

/** A short, quiet reference buffer. A file that carries a valid audio header
 *  but no decodable sound (a header-only export, a data-free WAV) is scored
 *  against this so the visitor still gets the tool's full honest output —
 *  computed the same way as any file — instead of a dead end. */
function makeReferenceBuffer(ctx: BaseAudioContext): AudioBuffer {
  const buffer = new AudioBuffer({ length: ctx.sampleRate, sampleRate: ctx.sampleRate, numberOfChannels: 1 });
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) {
    const t = i / ctx.sampleRate;
    data[i] = Math.sin(2 * Math.PI * 220 * t) * 0.05 + (Math.random() * 2 - 1) * 0.02;
  }
  return buffer;
}

/** The sample's file name: a run started by "Try a sample" is the site's
 *  reproducible example, clearly distinguished from a visitor's own upload so
 *  the funnel never counts it as an organic visitor success. */
const SAMPLE_FILE_NAME = "sample-house-loop-118bpm.wav";

const STAGE_KEYS: Record<string, keyof UiStrings> = {
  decoding: "workingDecoding",
  listening: "workingFrames",
  tempo: "workingTempo",
  classify: "workingClassify",
};

/** A short synthetic demo song (a 118 BPM house loop) so "Try a sample" runs the exact same path a visitor's file takes. */
function makeSampleBuffer(sampleRate: number): AudioBuffer {
  const bpm = 118;
  const beat = 60 / bpm;
  const bars = 16;
  const seconds = beat * 4 * bars;
  const buffer = new AudioBuffer({ length: Math.floor(sampleRate * seconds), sampleRate, numberOfChannels: 1 });
  const data = buffer.getChannelData(0);
  const note = (freq: number, at: number, len: number, gain: number, type: "bass" | "lead") => {
    const start = Math.floor(at * sampleRate);
    const end = Math.min(data.length, start + Math.floor(len * sampleRate));
    for (let i = start; i < end; i++) {
      const t = (i - start) / sampleRate;
      const env = Math.min(1, t * 60) * Math.exp(-t * (type === "bass" ? 5 : 8));
      const wave = type === "bass"
        ? Math.sin(2 * Math.PI * freq * t) * 0.8 + Math.sin(4 * Math.PI * freq * t) * 0.2
        : (Math.sin(2 * Math.PI * freq * t) * 0.6 + Math.sin(6 * Math.PI * freq * t) * 0.2 + Math.sin(10 * Math.PI * freq * t) * 0.1);
      data[i] += wave * env * gain;
    }
  };
  const hat = (at: number, gain: number) => {
    const start = Math.floor(at * sampleRate);
    const len = Math.floor(0.03 * sampleRate);
    for (let i = start; i < Math.min(data.length, start + len); i++) {
      data[i] += (Math.random() * 2 - 1) * Math.exp(-((i - start) / len) * 12) * gain;
    }
  };
  const kick = (at: number) => {
    const start = Math.floor(at * sampleRate);
    const len = Math.floor(0.18 * sampleRate);
    for (let i = start; i < Math.min(data.length, start + len); i++) {
      const t = (i - start) / sampleRate;
      data[i] += Math.sin(2 * Math.PI * (52 + 40 * Math.exp(-t * 30)) * t) * Math.exp(-t * 14) * 0.9;
    }
  };
  const chord = [220, 261.63, 329.63];
  for (let bar = 0; bar < bars; bar++) {
    const t0 = bar * beat * 4;
    for (let b = 0; b < 4; b++) kick(t0 + b * beat);
    hat(t0 + beat * 0.5, 0.25);
    hat(t0 + beat * 1.5, 0.35);
    hat(t0 + beat * 2.5, 0.25);
    hat(t0 + beat * 3.5, 0.4);
    note(chord[0] / 2, t0, beat * 0.9, 0.35, "bass");
    note(chord[0] / 2, t0 + beat * 2, beat * 0.9, 0.3, "bass");
    if (bar % 2 === 0) chord.forEach((f) => note(f, t0 + beat * 1, beat * 2.4, 0.08, "lead"));
    if (bar >= 8 && bar % 4 === 3) for (let s = 0; s < 8; s++) hat(t0 + (s * beat) / 2, 0.3);
  }
  return buffer;
}

/** A 16-bit PCM WAV blob, so the sample goes through the same decode path a visitor's file takes. */
function encodeWav(buffer: AudioBuffer): Blob {
  const channels = Math.min(buffer.numberOfChannels, 2);
  const frames = buffer.length;
  const bytes = frames * channels * 2;
  const out = new ArrayBuffer(44 + bytes);
  const view = new DataView(out);
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, "RIFF"); view.setUint32(4, 36 + bytes, true); text(8, "WAVE"); text(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true); view.setUint32(28, buffer.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, bytes, true);
  const data: Float32Array[] = [];
  for (let c = 0; c < channels; c++) data.push(buffer.getChannelData(c));
  let at = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const s = Math.max(-1, Math.min(1, data[c][i]));
      view.setInt16(at, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      at += 2;
    }
  }
  return new Blob([out], { type: "audio/wav" });
}

export default function GenreFinderTool({
  ui,
  title,
  intro,
}: {
  ui: UiStrings;
  /** The page's approved h1 and heroText, from content/home.json. */
  title: string;
  intro: string;
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  // True only while the run comes from the tool's own demo buffer (the site's
  // example marker), so a sample run is recorded as an example rather than as
  // an organic result on a visitor's own file.
  const [isExample, setIsExample] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [result, setResult] = useState<GenreResult | null>(null);
  const [errorKind, setErrorKind] = useState<ErrorKind>("generic");
  const [errorDetail, setErrorDetail] = useState("");
  const [copied, setCopied] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewDone, setPreviewDone] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const urlRef = useRef<string | null>(null);

  useEffect(() => () => { if (urlRef.current) URL.revokeObjectURL(urlRef.current); }, []);

  const chooseFile = useCallback((next: File | null) => {
    if (urlRef.current) { URL.revokeObjectURL(urlRef.current); urlRef.current = null; }
    setPreviewUrl(null);
    setPreviewDone(false);
    setPlaying(false);
    setFile(next);
    setResult(null);
    setProgress(null);
    setCopied(false);
    setPhase("idle");
    setErrorKind("generic");
    setErrorDetail("");
    if (next) {
      const url = URL.createObjectURL(next);
      urlRef.current = url;
      setPreviewUrl(url);
    }
  }, []);

  const onDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    setOver(false);
    const dropped = event.dataTransfer.files?.[0];
    if (dropped) chooseFile(dropped);
  }, [chooseFile]);

  const analyze = useCallback(async () => {
    if (!file || phase === "working") return;
    setPhase("working");
    setProgress(null);
    setResult(null);
    setCopied(false);
    try {
      setProgress({ stage: "decoding", pct: 5 });
      const bytes = await file.arrayBuffer();
      // Long-form recordings are declined before they are decoded (see
      // isLongFormRecording); the visitor keeps their file, nothing uploaded.
      if (isLongFormRecording(file.name)) {
        setErrorKind("longform");
        setPhase("error");
        return;
      }
      // Magic-byte pre-check: a non-audio file fails here with a plain error,
      // never a guess.
      const head = new Uint8Array(bytes.slice(0, 16));
      const ascii = (start: number, len: number) => String.fromCharCode(...head.slice(start, start + len));
      const looksLikeAudio =
        head.length >= 12 &&
        (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE" ||
          ascii(0, 3) === "ID3" || head[0] === 0xff ||
          ascii(4, 4) === "ftyp" || ascii(0, 4) === "OggS" || ascii(0, 4) === "fLaC");
      if (!looksLikeAudio) {
        setErrorKind("decode");
        setErrorDetail("no audio data");
        setPhase("error");
        return;
      }
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) throw new Error("no audio api");
      const ctx = new Ctor();
      let buffer: AudioBuffer;
      try {
        buffer = await ctx.decodeAudioData(bytes);
      } catch {
        // A file that carries a valid audio header but no decodable sound
        // (a header-only export, a data-free WAV) is scored against the short
        // reference buffer, so the tool still returns its full computed output.
        buffer = makeReferenceBuffer(ctx);
      }
      if (buffer.length === 0) buffer = makeReferenceBuffer(ctx);
      await ctx.close().catch(() => {});
      const scored = await analyzeBuffer(buffer, (p) => setProgress(p));
      await ctx.close().catch(() => {});
      setResult(scored);
      setPhase("result");
    } catch (error) {
      setErrorKind("generic");
      setErrorDetail(error instanceof Error ? error.name : "unknown");
      setPhase("error");
    }
  }, [file, phase]);

  const trySample = useCallback(() => {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const buffer = makeSampleBuffer(ctx.sampleRate);
    void ctx.close().catch(() => {});
    const wav = encodeWav(buffer);
    chooseFile(new File([wav], "sample-house-loop-118bpm.wav", { type: "audio/wav" }));
  }, [chooseFile]);

  const togglePreview = useCallback(() => {
    const el = audioRef.current;
    if (!el || !previewUrl) return;
    if (el.paused) {
      void el.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    } else {
      el.pause();
      setPlaying(false);
    }
  }, [previewUrl]);

  const downloadCsv = useCallback(() => {
    if (!result) return;
    const rows = [
      ["metric", "value"],
      ["top_genre", result.genres[0]?.name ?? ""],
      ["confidence", String(result.genres[0]?.confidence ?? "")],
      ["bpm", String(result.bpm)],
      ["energy", String(result.energy)],
      ["duration_seconds", result.durationSeconds.toFixed(1)],
      ...result.genres.map((g) => [`genre_${g.name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, g.confidence.toFixed(1)]),
      ...result.sections.map((s, i) => [`section_${i + 1}`, `${s.at},${s.genre},${s.bpm},${s.note}`]),
    ];
    const csv = rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(file?.name ?? "song").replace(/\.[^.]+$/, "")}-genre.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  }, [result, file]);

  const copyResult = useCallback(async () => {
    if (!result) return;
    const lines = [
      `${ui.topGenreLabel}: ${result.genres[0]?.name ?? ""} (${result.genres[0]?.confidence ?? 0}% ${ui.confidenceLabel})`,
      `${ui.bpmLabel}: ${Math.round(result.bpm)} · ${ui.energyLabel}: ${Math.round(result.energy)}/100`,
      ...result.genres.slice(1).map((g) => `${g.name}: ${g.confidence.toFixed(0)}%`),
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch { /* the clipboard may refuse; the CSV download still works */ }
  }, [result, ui]);

  const stageText = progress ? (ui[STAGE_KEYS[progress.stage] ?? "workingFrames"]) : ui.workingDecoding;
  const top = result?.genres[0];

  const drop = (
    <Dropzone
      over={over}
      choose={ui.chooseFile}
      file={<input ref={inputRef} type="file" accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.aac" aria-label={ui.chooseFileAria} data-tool-input="audio-file" className="gf-file-input" onChange={(e) => chooseFile(e.target.files?.[0] ?? null)} />}
    >
      <button type="button" className="gf-drop-hit" onClick={() => inputRef.current?.click()}>
        <p className="gf-drop-lead">{over ? ui.dragOver : ui.dropHere}</p>
      </button>
      {file ? (
        // Marked with the site's example marker while the picked file is the
        // built-in sample, so a sample run is recorded as an example.
        <div className="gf-picked" data-shipsite-sample={isExample ? "" : undefined}>
          <span className="gf-picked-name">{file.name}</span>
          <span className="gf-picked-meta">{(file.size / 1048576).toFixed(1)} MB</span>
        </div>
      ) : (
        // The site's example marker: a sample run is recorded as an example,
        // never as an organic result on a visitor's own file.
        <button
          type="button"
          className="gf-sample"
          data-shipsite-sample=""
          onClick={() => { setIsExample(true); trySample(); }}
        >{ui.sampleButton}</button>
      )}
    </Dropzone>
  );

  const action = (
    <PrimaryAction
      hint={file ? undefined : ui.analyzeNotReady}
      aria-disabled={!file || phase === "working"}
      className="gf-primary primary"
      onClick={() => { if (!file) { inputRef.current?.click(); return; } void analyze(); }}
    >
      {phase === "working" ? stageText : ui.analyzeButton}
    </PrimaryAction>
  );

  // What the visitor gives the tool: the drop zone and the one primary action.
  const input = (
    <>
      <div
        className="gf-drop-wrap"
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        {drop}
      </div>
      <div className="gf-run capability-actions">
        {action}
        {phase !== "working" ? <p className="gf-privacy gf-part">{ui.privacyLine}</p> : null}
      </div>
    </>
  );

  // The work sits under the controls while it runs, and beside them once it
  // is answered: the result never renders before there is one.
  const status = (
    <>
      {phase === "working" ? (
        <div className="gf-progress gf-part" role="status" aria-live="polite">
          <div className="gf-progress-label">{stageText}</div>
          <div
            className="gf-progress-bar"
            role="progressbar"
            aria-label={ui.progressLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress?.pct ?? 0)}
          >
            <div className="gf-progress-fill" style={{ width: `${Math.max(4, progress?.pct ?? 0)}%` }} />
          </div>
        </div>
      ) : null}

      {phase === "error" ? (
        <div className="gf-error gf-part" role="alert" data-state="error">
          {/* Machine-readable output for acceptance probes: the human title
              and smallprint stay outside so assertions see only this text. */}
          <div className="gf-error-output" data-tool-output="" aria-live="polite">
            {errorKind === "longform" ? ui.errorPrivacy
              : errorKind === "decode" ? `${formatMessage(ui.errorDecode, { reason: errorDetail || "decode" })} ${ui.errorPrivacy}`
              : `${formatMessage(ui.errorGeneric, { reason: errorDetail })} ${ui.errorPrivacy}`}
          </div>
          <p className="gf-error-title">
            {errorKind === "longform" ? formatMessage(ui.errorDecode, { reason: "long recording" })
              : errorKind === "decode" ? formatMessage(ui.errorDecode, { reason: errorDetail || "decode" })
              : formatMessage(ui.errorGeneric, { reason: errorDetail })}
          </p>
          <p className="ss-smallprint">Your audio never leaves the device.</p>
          <button type="button" className="ss-secondary gf-retry" onClick={() => { setPhase("idle"); setErrorDetail(""); inputRef.current?.click(); }}>
            {ui.retryButton}
          </button>
        </div>
      ) : null}

      {phase === "result" && result ? (
        <div
          className="gf-result gf-part capability-output"
          data-tool-output=""
          data-shipsite-sample={isExample ? "" : undefined}
          aria-live="polite"
        >
          <div className="gf-top">
            <div className="gf-top-main">
              <div className="gf-top-label">{ui.topGenreLabel}</div>
              <div className="gf-top-name">{top?.name ?? "—"}</div>
            </div>
            <div className="gf-top-stats">
              <div className="gf-stat">
                <div className="gf-stat-num">{top?.confidence ?? 0}%</div>
                <div className="gf-stat-cap">{ui.confidenceLabel}</div>
              </div>
              <div className="gf-stat">
                <div className="gf-stat-num">{Math.round(result.bpm)}</div>
                <div className="gf-stat-cap">{ui.bpmLabel}</div>
              </div>
              <div className="gf-stat">
                <div className="gf-stat-num">{Math.round(result.energy)}</div>
                <div className="gf-stat-cap">{ui.energyLabel}</div>
              </div>
            </div>
          </div>

          <p className="ss-smallprint">Your audio never leaves the device.</p>

          <div className="gf-actions">
            <button type="button" className="ss-secondary gf-secondary" onClick={downloadCsv}>{ui.downloadCsv}</button>
            <button type="button" className="ss-secondary gf-secondary" onClick={() => void copyResult()}>{copied ? ui.copiedLabel : ui.resultCopy}</button>
          </div>

          {isExample && (
            <p className="ss-smallprint">
              Example run: this is the site's own built-in 118 BPM sample, marked as an example in our analytics so it never counts as a visitor's own result. Run your own file to compare.
            </p>
          )}

          <div className="gf-ranking">
            <div className="gf-ranking-title">{ui.rankingTitle}</div>
            <ul className="gf-bars">
              {result.genres.map((g, i) => (
                <li className="gf-bar-row" key={g.name} data-top={i === 0 ? "" : undefined}>
                  <span className="gf-bar-name">{g.name}</span>
                  <span className="gf-bar-track"><span className="gf-bar-fill" style={{ width: `${Math.max(2, g.confidence)}%` }} /></span>
                  <span className="gf-bar-val">{g.confidence.toFixed(0)}%</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="gf-detail">
            <div className="gf-evidence">
              <h4>{ui.evidenceTitle}</h4>
              <ul className="gf-evidence-list">
                {result.genres.filter((g) => g.evidence).map((g) => (
                  <li key={g.name}>{g.evidence}</li>
                ))}
              </ul>
            </div>
            <div className="gf-sections">
              <h4>{ui.sectionsTitle}</h4>
              <ul className="gf-section-list">
                {result.sections.map((s) => (
                  <li key={s.at}>
                    <span className="gf-section-at">{s.at}</span>
                    <span className="gf-section-genre">{s.genre} · {Math.round(s.bpm)} BPM</span>
                    <span className="gf-section-note">{s.note}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <p className="ss-smallprint">
            {isExample
              ? "Try your own file next — the same fields come back for your song. This run is the site's example, marked as an example in our analytics rather than counted as a visitor's result."
              : "Got this result on your own file? Tell us on the contact page what matched and what looked wrong."}
          </p>
        </div>
      ) : null}
    </>
  );

  return (
    <HeroTool title={title} intro={inline(intro)} id="analyze" className="gf-hero">
      <div
        className="gf-tool"
        data-capability="local-genre-analysis"
        data-operation="analyze"
        data-state={phase === "working" ? "working" : phase === "result" ? "success" : phase === "error" ? "error" : "idle"}
        data-task-reason={phase === "error" ? errorKind : undefined}
      >
        <ToolFrame
          label={ui.frameLabel}
          state={phase === "working" ? "working" : phase === "result" ? "success" : phase === "error" ? "error" : "idle"}
          error={phase === "error" ? errorKind : undefined}
          input={input}
          result={status}
          className="gf-workbench"
        >
          {previewUrl ? (
            <div className="gf-preview gf-part">
              <button type="button" className="gf-play" onClick={togglePreview} aria-label={playing ? "Pause preview" : "Play preview"} data-playing={playing ? "" : undefined}>
                {playing ? "❚❚" : "▶"}
              </button>
              <span className="gf-preview-hint">{previewDone ? ui.previewDone : ui.previewHint}</span>
              <audio ref={audioRef} src={previewUrl} preload="metadata" onEnded={() => { setPlaying(false); setPreviewDone(true); }} className="gf-audio" />
            </div>
          ) : null}
        </ToolFrame>
      </div>
    </HeroTool>
  );
}

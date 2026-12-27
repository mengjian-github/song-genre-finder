// Song Genre Finder's analysis engine — pure, in-browser computation.
// No model download, no network, no upload: the audio is decoded by the
// browser, reduced to frames, measured and scored here. Everything below
// runs on plain typed arrays.

export type GenreScore = {
  name: string;
  confidence: number; // 0..100, whole set sums to 100
  evidence: string;
};

export type SectionNote = {
  at: string; // m:ss
  genre: string;
  energy: number;
  bpm: number;
  note: string;
};

export type GenreResult = {
  genres: GenreScore[];
  bpm: number;
  energy: number; // 0..100 perceived loudness/density
  sections: SectionNote[];
  durationSeconds: number;
};

const FFT_SIZE = 1024;

function toMono(buffer: AudioBuffer): Float32Array {
  const len = buffer.length;
  const mono = new Float32Array(len);
  let largest = 0, useChannel = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    let power = 0;
    for (let i = 0; i < len; i++) {
      mono[i] += data[i] / buffer.numberOfChannels;
      power += data[i] * data[i];
    }
    if (power > largest) { largest = power; useChannel = ch; }
  }
  if (buffer.numberOfChannels > 1 && mono.reduce((sum, v) => sum + v * v, 0) < largest * .001)
    return buffer.getChannelData(useChannel);
  return mono;
}

function verifySignal(data: Float32Array, rate: number) {
  const window = Math.max(1, Math.round(rate * .005));
  let active = 0, peak = 0;
  for (let i = 0; i < data.length; i += window) {
    let sum = 0;
    for (let k = i; k < Math.min(data.length, i + window); k++) sum += data[k] * data[k];
    const rms = Math.sqrt(sum / window);
    if (rms > .001) active += window;
    peak = Math.max(peak, rms);
  }
  if (peak < 1e-4) throw new Error("silent");
  if (active < Math.min(data.length * .08, rate * 1.5)) throw new Error("insufficient-audio");
}

function fftMagnitudes(frame: Float32Array, out: Float32Array): void {
  const n = frame.length;
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  re.set(frame);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  for (let i = 0; i < n / 2; i++) out[i] = Math.hypot(re[i], im[i]);
}

function hamming(frame: Float32Array): Float32Array {
  const n = frame.length;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = frame[i] * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1)));
  return out;
}

type BandEnergy = [sub: number, bass: number, lowMid: number, mid: number, highMid: number, high: number];

function bandEnergies(mag: Float32Array, sampleRate: number): BandEnergy {
  const bands: BandEnergy = [0, 0, 0, 0, 0, 0];
  let power = 0;
  for (let i = 1; i < mag.length; i++) {
    const hz = i * sampleRate / FFT_SIZE;
    if (hz < 20 || hz > 11000) continue;
    const k = hz < 100 ? 0 : hz < 250 ? 1 : hz < 800 ? 2 : hz < 2000 ? 3 : hz < 5000 ? 4 : 5;
    const squared = mag[i] * mag[i];
    bands[k] += squared;
    power += squared;
  }
  for (let i = 0; i < 6; i++) bands[i] /= power || 1;
  return bands;
}

type FrameFeat = {
  rms: number;
  zc: number;
  bands: BandEnergy;
  centroid: number;
  flux: number;
  peak: number;
  narrow: boolean;
  noise: boolean;
};

type SegmentStat = { frames: FrameFeat[]; fluxes: number[] };

function frameFeatures(data: Float32Array, sampleRate: number, hop: number, cb: (f: FrameFeat | null, pos: number) => void) {
  const mag = new Float32Array(FFT_SIZE / 2);
  const prevMag = new Float32Array(mag.length);
  for (let pos = 0; pos + FFT_SIZE <= data.length; pos += hop) {
    const frame = data.subarray(pos, pos + FFT_SIZE);
    let rms = 0, zc = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      rms += frame[i] * frame[i];
      if (i > 0 && (frame[i] >= 0) !== (frame[i - 1] >= 0)) zc++;
    }
    rms = Math.sqrt(rms / FFT_SIZE);
    if (rms < 1e-4) {
      // Keep the quiet frames on the onset timeline. Dropping them speeds up the tempo.
      prevMag.fill(0);
      cb(null, pos);
      continue;
    }
    fftMagnitudes(hamming(frame), mag);
    const bands = bandEnergies(mag, sampleRate);
    let centroid = 0, flux = 0, sum = 0, power = 0, peak = 1, logs = 0;
    for (let i = 1; i < mag.length; i++) {
      sum += mag[i];
      logs += Math.log(1e-12 + mag[i]);
      power += mag[i] * mag[i];
      if (mag[i] > mag[peak]) peak = i;
      centroid += mag[i] * i * sampleRate / FFT_SIZE;
      flux += Math.max(0, mag[i] - prevMag[i]);
    }
    let core = 0;
    for (let i = Math.max(1, peak - 2); i <= Math.min(mag.length - 1, peak + 2); i++) core += mag[i] * mag[i];
    const bins = mag.length - 1;
    const flatness = Math.exp(logs / bins) / Math.max(1e-12, sum / bins);
    cb({ rms, zc: zc / FFT_SIZE, bands, centroid: centroid / (sum || 1), flux, peak,
      narrow: core >= power * 0.975, noise: flatness > 0.72 }, pos);
    prevMag.set(mag);
  }
}

// A genre estimate needs more than a repeating click, a steady test tone or
// stationary noise. This is a minimum-evidence check, not a speech detector.
function sufficient(frames: FrameFeat[], frameRate: number, duration: number) {
  const active = frames.filter(f => f.rms >= .001);
  if (duration < 1.4 || active.length < frameRate * .65) return false;
  if (active.filter(f => f.noise).length > active.length * .88) return false;
  const narrow = active.filter(f => f.narrow);
  const peaks = new Set(narrow.map(f => f.peak));
  if (narrow.length > active.length * .82 && peaks.size < 3) return false;
  const loudest = active.reduce((p, f) => Math.max(p, f.rms), 0);
  const sustained = active.filter(f => f.rms > loudest * .12);
  if (sustained.length < Math.min(duration * .10, 1.2) * frameRate) return false;
  let change = 0;
  for (let i = 1; i < active.length; i++) {
    for (let k = 0; k < 6; k++) change += Math.abs(active[i].bands[k] - active[i - 1].bands[k]);
  }
  return change / active.length > .006 || peaks.size >= 3;
}

function estimateTempo(segments: SegmentStat[], sampleRate: number, hop: number) {
  const none = {bpm:0, strength:0};
  const flux = segments.flatMap(s => s.fluxes);
  const hz = sampleRate / hop;
  if (flux.length < hz * 1.5) return none;
  const mean = flux.reduce((sum, n) => sum + n, 0) / flux.length;
  for (let i = 0; i < flux.length; i++) flux[i] = Math.max(0, flux[i] - mean);
  const energy = flux.reduce((s, v) => s + v * v, 0);
  if (!(energy > 0)) return none;
  const corr = (lag: number) => {
    let score = 0;
    for (let i = 0; i + lag < flux.length; i++) score += flux[i] * flux[i + lag];
    return score / energy;
  };
  let best = 0, bestLag = 0;
  for (let lag = Math.round(hz / 3); lag <= Math.round(hz); lag++) {
    const score = corr(lag);
    if (score > best) { best = score; bestLag = lag; }
  }
  if (best < .105) return none;
  const l = corr(bestLag - 1), r = corr(bestLag + 1);
  const offset = (r - l) / Math.max(1e-9, 2 * (2 * best - l - r));
  return { bpm: Math.round(60 * hz / (bestLag + Math.max(-.5, Math.min(.5, offset)))), strength: clamp01(best) };
}


type Stats = { bpm: number; zcr: number; bands: BandEnergy; centroid: number; perc: number; harm: number; energy: number; tempoSteady: number };
type GenreDef = { name: string; score: (f: Stats) => [number, string] };

const share = (x: number) => Math.round(x * 100) + "%";
const tempo = (f: Stats) => f.bpm ? "estimated " + f.bpm + " BPM" : "no clear tempo";
const low = (f: Stats) => f.bands[0] + f.bands[1];
const level = (f: Stats) => Math.round(f.energy) + "/100 energy";
const mid = (f: Stats) => f.bands[2] + f.bands[3];
// Estimate relative profile weights. A band measurement cannot identify
// individual instruments, a singer, a production method or a trained model.
const GENRES: GenreDef[] = [
  { name: "Electronic / Dance", score: f => [
    .42 * bell(f.bpm, 125, 24) + .25 * clamp01(low(f) / .6) + .33 * f.tempoSteady,
    tempo(f) + ", " + share(low(f)) + " below 250 Hz, beat correlation " + f.tempoSteady.toFixed(2)] },
  { name: "Hip-Hop", score: f => [
    .45 * bell(f.bpm, 90, 18) + .35 * clamp01(low(f) / .5) + .20 * f.perc,
    share(low(f)) + " below 250 Hz, " + tempo(f)] },
  { name: "Pop", score: f => [
    .40 * bell(f.bpm, 112, 22) + .30 * clamp01(f.bands[3] / .3) + .30 * clamp01(f.energy / 100),
    share(f.bands[3]) + " at 800–2,000 Hz, " + level(f) + ", " + tempo(f)] },
  { name: "Rock", score: f => [
    .35 * bell(f.bpm, 130, 35) + .35 * clamp01(mid(f) / .65) + .30 * (1 - f.harm),
    share(mid(f)) + " at 250–2,000 Hz, " + tempo(f)] },
  { name: "Metal", score: f => [
    .35 * bell(f.bpm, 155, 45) + .40 * clamp01((f.bands[3] + f.bands[4]) / .5) + .25 * clamp01(f.energy / 90),
    share(f.bands[3] + f.bands[4]) + " at 800–5,000 Hz, " + level(f)] },
  { name: "Jazz", score: f => [
    .30 * bell(f.bpm, 115, 45) + .40 * f.harm + .30 * (1 - f.tempoSteady),
    Math.round(f.centroid) + " Hz spectral centre, " + tempo(f)] },
  { name: "Classical", score: f => [
    .45 * f.harm + .30 * clamp01(f.centroid / 1500) + .25 * (1 - f.perc),
    Math.round(f.centroid) + " Hz spectral centre, " + share(low(f)) + " below 250 Hz"] },
  { name: "Ambient", score: f => [
    .40 * (1 - clamp01(f.energy / 60)) + .30 * (1 - f.perc) + .30 * clamp01(f.centroid / 900),
    level(f) + ", " + Math.round(f.centroid) + " Hz spectral centre"] },
  { name: "Reggae", score: f => [
    .40 * bell(f.bpm, 80, 14) + .30 * clamp01(f.bands[0] / .35) + .30 * bell(f.tempoSteady, .5, .4),
    share(f.bands[0]) + " below 100 Hz, " + tempo(f)] },
  { name: "R&B / Funk", score: f => [
    .35 * bell(f.bpm, 100, 16) + .35 * f.perc + .30 * clamp01(f.bands[2] / .45),
    share(f.bands[2]) + " at 250–800 Hz, " + tempo(f)] },
  { name: "Folk / Country", score: f => [
    .40 * bell(f.bpm, 105, 30) + .35 * clamp01(f.bands[2] / .45) + .25 * (1 - clamp01(f.bands[0] / .25)),
    share(f.bands[2]) + " at 250–800 Hz, " + share(f.bands[0]) + " below 100 Hz"] },
];


function bell(x: number, centre: number, width: number): number {
  const d = Math.abs(x - centre) / width;
  return Math.max(0, 1 - d * d);
}

export type Progress = { stage: string; pct: number };

export async function analyzeBuffer(
  buffer: AudioBuffer,
  onProgress?: (p: Progress) => void,
): Promise<GenreResult> {
  const sampleRate = buffer.sampleRate;
  const mono = toMono(buffer);
  const duration = buffer.duration;
  if (!mono.length) throw new Error("empty");
  verifySignal(mono, sampleRate);
  const hop = FFT_SIZE / 2;

  // Build 8 segments across the track so section changes can be found.
  const SEGMENTS = Math.min(8, Math.max(1, Math.floor(duration / 4)));
  const segLen = Math.floor(mono.length / SEGMENTS);
  const segments: SegmentStat[] = [];
  for (let s = 0; s < SEGMENTS; s++) {
    segments.push({ frames: [], fluxes: [] });
  }

  onProgress?.({ stage: "listening", pct: 20 });
  await tick();
  frameFeatures(mono, sampleRate, hop, (f, pos) => {
    const seg = segments[Math.min(SEGMENTS - 1, Math.floor(pos / Math.max(1, segLen)))];
    if (f) seg.frames.push(f);
    seg.fluxes.push(f?.flux ?? 0);
  });

  onProgress?.({ stage: "tempo", pct: 55 });
  await tick();

  const all = segments.flatMap(s => s.frames);
  if (!sufficient(all, sampleRate / hop, duration)) throw new Error("insufficient-audio");
  const measure = (frames: FrameFeat[], timing: {bpm:number;strength:number}): Stats => {
    const n = frames.length || 1;
    let rms = 0, zcr = 0, centroid = 0, flux = 0;
    const bands = new Float32Array(6);
    for (const f of frames) {
      rms += f.rms; zcr += f.zc; centroid += f.centroid; flux += f.flux;
      for (let b = 0; b < 6; b++) bands[b] += f.bands[b];
    }
    for (let b = 0; b < 6; b++) bands[b] /= n;
    const meanRms = rms / n;
    // Percussiveness: share of frame energy in sub+bass vs sustained mids.
    const low = bands[0] + bands[1];
    const mid = bands[2] + bands[3] + bands[4] + bands[5];
    const perc = Math.min(1, (low / (low + mid + 1e-9) - 0.25) / 0.5);
    // Harmonicity: steady spectral shape, few onsets relative to frames.
    const harm = Math.min(1, 1 - Math.min(1, (flux / n) / 25));
    const tempoSteady = timing.strength;
    return {
      bpm: timing.bpm,
      zcr: zcr / n,
      bands: bands as unknown as BandEnergy,
      centroid: centroid / n,
      perc: clamp01(perc),
      harm: clamp01(harm),
      energy: clamp01((20 * Math.log10(Math.max(meanRms, 1e-6)) + 60) / 60) * 100,
      tempoSteady: clamp01(tempoSteady),
    };
  };

  onProgress?.({ stage: "classify", pct: 70 });
  await tick();
  const timing = estimateTempo(segments, sampleRate, hop);
  const bpm = timing.bpm;
  const whole = measure(all, timing);
  const raw = GENRES.map((g) => {
    const [v, ev] = g.score(whole);
    return { name: g.name, v: Math.max(0.02, v), evidence: ev };
  });
  const sum = raw.reduce((a, g) => a + g.v, 0);
  const genres: GenreScore[] = raw
    .map((g) => ({ name: g.name, confidence: Math.round((g.v / sum) * 1000) / 10, evidence: g.evidence }))
    .sort((a, b) => b.confidence - a.confidence);

  const sections: SectionNote[] = [];
  for (const [i, seg] of segments.entries()) {
    const at = fmtTime((i * segLen) / sampleRate);
    if (!sufficient(seg.frames, sampleRate / hop, duration / SEGMENTS)) continue;
    const local = measure(seg.frames, estimateTempo([seg], sampleRate, hop));
    const genre = topGenre(local, GENRES);
    sections.push({ at, genre, bpm: local.bpm, energy: Math.round(local.energy),
      note: level(local) + ", " + share(low(local)) + " below 250 Hz" });
  }

  onProgress?.({ stage: "done", pct: 100 });
  return {
    genres: genres.slice(0, 5),
    bpm,
    energy: Math.round(whole.energy),
    sections,
    durationSeconds: Math.round(duration * 10) / 10,
  };
}

function clamp01(v: number): number { return Math.max(0, Math.min(1, v)); }
function topGenre(stat: { bpm: number; zcr: number; bands: BandEnergy; centroid: number; perc: number; harm: number; energy: number; tempoSteady: number }, defs: GenreDef[]): string {
  let best = "Pop", bv = -1;
  for (const d of defs) {
    const [v] = d.score(stat);
    if (v > bv) { bv = v; best = d.name; }
  }
  return best;
}
export function fmtTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
function tick(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

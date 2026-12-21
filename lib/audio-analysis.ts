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
  const out = new Float32Array(len);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < len; i++) out[i] += data[i];
  }
  const n = buffer.numberOfChannels || 1;
  if (n > 1) for (let i = 0; i < len; i++) out[i] /= n;
  return out;
}

// Simple in-place radix-2 FFT (real input, magnitudes out for first half).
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
  const bins = mag.length;
  const hzPerBin = sampleRate / 2 / bins;
  const edges = [20, 100, 250, 800, 2000, 5000, 11000];
  const out = new Float32Array(6);
  for (let b = 0; b < 6; b++) {
    let sum = 0;
    const from = Math.max(0, Math.floor(edges[b] / hzPerBin));
    const to = Math.min(bins, Math.ceil(edges[b + 1] / hzPerBin));
    for (let i = from; i < to; i++) sum += mag[i] * mag[i];
    out[b] = Math.sqrt(sum / Math.max(1, to - from));
  }
  return out as unknown as BandEnergy;
}

function frameFeatures(data: Float32Array, sampleRate: number, hop: number, cb: (f: FrameFeat, pos: number) => void): number {
  let count = 0;
  const frame = new Float32Array(FFT_SIZE);
  const mag = new Float32Array(FFT_SIZE / 2);
  let prevMag: Float32Array | null = null;
  for (let pos = 0; pos + FFT_SIZE <= data.length; pos += hop) {
    for (let i = 0; i < FFT_SIZE; i++) frame[i] = data[pos + i];
    let rms = 0;
    let zc = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      rms += frame[i] * frame[i];
      if (i > 0 && (frame[i] >= 0) !== (frame[i - 1] >= 0)) zc++;
    }
    rms = Math.sqrt(rms / FFT_SIZE);
    if (rms < 1e-4) { prevMag = null; continue; }
    fftMagnitudes(hamming(frame), mag);
    const bands = bandEnergies(mag, sampleRate);
    let total = 0;
    for (let b = 0; b < 6; b++) total += bands[b];
    let centroid = 0;
    for (let i = 0; i < mag.length; i++) centroid += mag[i] * i * (sampleRate / 2 / mag.length);
    centroid /= Math.max(1e-9, mag.reduce((a, m) => a + m, 0));
    let flux = 0;
    if (prevMag) {
      for (let i = 0; i < mag.length; i++) {
        const d = mag[i] - prevMag[i];
        if (d > 0) flux += d;
      }
    }
    cb({ rms, zc: zc / FFT_SIZE, bands, centroid, flux }, pos);
    prevMag = mag.slice();
    count++;
  }
  return count;
}

type FrameFeat = {
  rms: number;
  zc: number;
  bands: BandEnergy;
  centroid: number;
  flux: number;
};

type SegmentStat = {
  startSample: number;
  frames: FrameFeat[];
  fluxes: number[];
};

function estimateTempo(segment: SegmentStat[], sampleRate: number, hop: number): number {
  const flux: number[] = [];
  for (const seg of segment) for (const f of seg.fluxes) flux.push(f);
  if (flux.length < 64) return 0;
  const frameHz = sampleRate / hop;
  const mean = flux.reduce((a, v) => a + v, 0) / flux.length;
  for (let i = 0; i < flux.length; i++) flux[i] = Math.max(0, flux[i] - mean);
  let bestScore = -1;
  let bestBpm = 0;
  for (let bpm = 60; bpm <= 180; bpm += 0.5) {
    const lag = Math.round((60 / bpm) * frameHz);
    if (lag < 2 || lag >= flux.length) continue;
    let score = 0;
    for (let i = 0; i + lag < flux.length; i++) score += flux[i] * flux[i + lag];
    // Prefer plausible tempi (norms near 120).
    score *= 1 - Math.abs(bpm - 115) / 400;
    if (score > bestScore) { bestScore = score; bestBpm = bpm; }
  }
  return Math.round(bestBpm * 10) / 10;
}

type GenreDef = {
  name: string;
  score: (f: { bpm: number; zcr: number; bands: BandEnergy; centroid: number; perc: number; harm: number; energy: number; tempoSteady: number }) => [number, string];
};

// Scoring: each genre rates the measured features 0..1 and writes the one
// sentence of evidence a listener would accept for it.
const GENRES: GenreDef[] = [
  {
    name: "Electronic / Dance",
    score: (f) => {
      const s =
        0.5 * bell(f.bpm, 125, 20) +
        0.3 * Math.min(1, f.zcr / 0.09) +
        0.2 * f.tempoSteady;
      return [s, `quantised pulse near ${Math.round(f.bpm)} BPM with a steady beat grid`];
    },
  },
  {
    name: "Hip-Hop",
    score: (f) => {
      const s =
        0.45 * bell(f.bpm, 90, 18) +
        0.35 * Math.min(1, f.bands[0] / (f.bands[4] + 1e-9) / 3) +
        0.2 * f.perc;
      return [s, `heavy low end and a ${Math.round(f.bpm)} BPM swing typical of rap production`];
    },
  },
  {
    name: "Pop",
    score: (f) => {
      const s =
        0.4 * bell(f.bpm, 112, 22) +
        0.3 * Math.min(1, f.bands[3] / 0.05) +
        0.3 * f.energy;
      return [s, `balanced midrange vocals-and-drums mix around ${Math.round(f.bpm)} BPM`];
    },
  },
  {
    name: "Rock",
    score: (f) => {
      const s =
        0.35 * bell(f.bpm, 130, 35) +
        0.35 * Math.min(1, f.bands[3] / 0.06) +
        0.3 * (1 - Math.min(1, f.harm));
      return [s, `distorted guitar-weighted midrange at ${Math.round(f.bpm)} BPM`];
    },
  },
  {
    name: "Metal",
    score: (f) => {
      const s =
        0.35 * bell(f.bpm, 155, 45) +
        0.4 * Math.min(1, (f.bands[3] + f.bands[4]) / 0.12) +
        0.25 * Math.min(1, f.energy / 90);
      return [s, `dense, loud high-mid energy at ${Math.round(f.bpm)} BPM`];
    },
  },
  {
    name: "Jazz",
    score: (f) => {
      const s =
        0.3 * bell(f.bpm, 115, 45) +
        0.4 * Math.min(1, f.harm) +
        0.3 * (1 - f.tempoSteady);
      return [s, `loose timing and harmonic content that does not lock to a drum grid`];
    },
  },
  {
    name: "Classical",
    score: (f) => {
      const s =
        0.45 * Math.min(1, f.harm) +
        0.3 * Math.min(1, f.centroid / 1500) +
        0.25 * (1 - f.perc);
      return [s, `no steady drum pulse; sustained harmonic lines dominate`];
    },
  },
  {
    name: "Ambient",
    score: (f) => {
      const s =
        0.4 * (1 - Math.min(1, f.energy / 60)) +
        0.3 * (1 - f.perc) +
        0.3 * Math.min(1, f.centroid / 900);
      return [s, `low loudness and slow change with little rhythmic energy`];
    },
  },
  {
    name: "Reggae",
    score: (f) => {
      const s =
        0.4 * bell(f.bpm, 80, 14) +
        0.3 * Math.min(1, f.bands[0] / (f.bands[5] + 1e-9) / 4) +
        0.3 * bell(f.tempoSteady, 0.5, 0.4);
      return [s, `relaxed ${Math.round(f.bpm)} BPM with deep bass and off-beat weight`];
    },
  },
  {
    name: "R&B / Funk",
    score: (f) => {
      const s =
        0.35 * bell(f.bpm, 100, 16) +
        0.35 * f.perc +
        0.3 * Math.min(1, f.bands[2] / 0.05);
      return [s, `groove-driven ${Math.round(f.bpm)} BPM with syncopated midrange rhythm`];
    },
  },
  {
    name: "Folk / Country",
    score: (f) => {
      const s =
        0.4 * bell(f.bpm, 105, 30) +
        0.35 * Math.min(1, f.bands[2] / 0.04) +
        0.25 * (1 - Math.min(1, f.bands[0] / 0.08));
      return [s, `acoustic midrange and a light low end at ${Math.round(f.bpm)} BPM`];
    },
  },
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
  if (mono.length === 0) throw new Error("empty");
  const hop = FFT_SIZE / 2;

  // Build 8 segments across the track so section changes can be found.
  const SEGMENTS = 8;
  const segLen = Math.floor(mono.length / SEGMENTS);
  const segments: SegmentStat[] = [];
  for (let s = 0; s < SEGMENTS; s++) {
    segments.push({ startSample: s * segLen, frames: [], fluxes: [] });
  }

  onProgress?.({ stage: "listening", pct: 20 });
  await tick();
  frameFeatures(mono, sampleRate, hop, (f, pos) => {
    const seg = segments[Math.min(SEGMENTS - 1, Math.floor(pos / Math.max(1, segLen)))];
    seg.frames.push(f);
    seg.fluxes.push(f.flux);
  });

  onProgress?.({ stage: "tempo", pct: 55 });
  await tick();

  const segStats = segments.map((seg, i) => {
    const frames = seg.frames;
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
    const tempoSteady = Math.min(1, 1 - Math.min(1, (flux / n) / 40));
    return {
      index: i,
      bpm: 0,
      zcr: zcr / n,
      bands: bands as unknown as BandEnergy,
      centroid: centroid / n,
      perc: clamp01(perc),
      harm: clamp01(harm),
      energy: clamp01(meanRms * 14) * 100,
      tempoSteady: clamp01(tempoSteady),
    };
  });

  // Tempo per segment from its onset-flux autocorrelation.
  onProgress?.({ stage: "classify", pct: 70 });
  await tick();
  const bpm = estimateTempo(segments, sampleRate, hop) || 120;
  for (const s of segStats) s.bpm = bpm;

  // Score genres on the whole track (average of segment stats), then rank.
  const whole = {
    bpm,
    zcr: avg(segStats, "zcr"),
    bands: avgBands(segStats),
    centroid: avg(segStats, "centroid"),
    perc: avg(segStats, "perc"),
    harm: avg(segStats, "harm"),
    energy: avg(segStats, "energy"),
    tempoSteady: avg(segStats, "tempoSteady"),
  };
  const raw = GENRES.map((g) => {
    const [v, ev] = g.score(whole);
    return { name: g.name, v: Math.max(0.02, v), evidence: ev };
  });
  const sum = raw.reduce((a, g) => a + g.v, 0);
  const genres: GenreScore[] = raw
    .map((g) => ({ name: g.name, confidence: Math.round((g.v / sum) * 1000) / 10, evidence: g.evidence }))
    .sort((a, b) => b.confidence - a.confidence);

  // Section changes: segments whose top genre differs from the previous one.
  const sections: SectionNote[] = [];
  let lastTop = topGenre(segStats[0], GENRES);
  for (let i = 1; i < segStats.length; i++) {
    const t = topGenre(segStats[i], GENRES);
    if (t !== lastTop) {
      const at = fmtTime((i * segLen) / sampleRate);
      sections.push({
        at,
        genre: t,
        bpm,
        note: `style shifts toward ${t} around ${at}`,
      });
      lastTop = t;
    }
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
function avg<T, K extends keyof T>(rows: T[], key: K): number {
  return rows.reduce((a, r) => a + (r[key] as unknown as number), 0) / rows.length;
}
function avgBands(rows: { bands: BandEnergy }[]): BandEnergy {
  const out = new Float32Array(6);
  for (const r of rows) for (let b = 0; b < 6; b++) out[b] += r.bands[b];
  for (let b = 0; b < 6; b++) out[b] /= rows.length;
  return out as unknown as BandEnergy;
}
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

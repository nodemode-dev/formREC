/**
 * Lip sync from the audio itself (Loom R2-45, FormRec's AI avatar). Pure, no DOM and no Node API, so the server (to
 * analyse a voice-over, src/features/ai/avatar.ts), the browser (the live studio avatar, the player, share pages) and
 * the tests run the same code.
 *
 * The audio is cut into 10 ms frames. For each frame (a 25 ms Hann window around it) the estimator measures the energy
 * (RMS), the zero-crossing rate, and the spectral power in four bands with Goertzel filters: below the first formant,
 * the first formant (250 to 1000 Hz), the second (1000 to 2800 Hz) and the fricative band (3 to 7 kHz). The power-weighted
 * centroids of the two formant bands stand in for F1 and F2. A small decision tree maps them to a viseme (the mouth shape
 * a sound needs): rest, mbp (lips pressed: a dip of energy inside speech), ah (wide open), eh, ee (spread), oo (rounded)
 * and ss (teeth, for fricatives). The labels are median-filtered so a single odd frame never flickers the mouth, and the
 * loudness gives each frame an intensity 0 to 3. One frame is one character (see `encode`), so a minute of speech is
 * 6000 characters in ai.json.
 *
 * This is an estimate, not a phoneme recogniser: it needs no model and no network and it follows what the voice does.
 */

export const FRAME_MS = 10

export const VISEMES = ['rest', 'mbp', 'ah', 'eh', 'ee', 'oo', 'ss'] as const
export type Viseme = (typeof VISEMES)[number]

export interface FrameFeatures { rms: number; zcrHz: number; f1: number; f2: number; low: number; hi: number }
export interface VisemeFrame { viseme: Viseme; level: number }

export interface EstimateOptions {
  /** Frames quieter than this (RMS, 0 to 1) are rest. Default: the larger of 0.003 and 8% of the voice's loud end. */
  floor?: number
  /** Cap on frames analysed (30 minutes by default). */
  maxFrames?: number
}

const TAU = Math.PI * 2
const F0_BAND = [100, 150, 200, 250]
const F1_BAND = Array.from({ length: 16 }, (_, i) => 250 + i * 50)
const F2_BAND = Array.from({ length: 19 }, (_, i) => 1000 + i * 100)
const HI_BAND = [3000, 3500, 4000, 4500, 5000, 5500, 6000, 6500, 7000]

/** Goertzel power of one frequency over a windowed block. */
function goertzel(block: Float32Array, rate: number, freq: number): number {
  const c = 2 * Math.cos((TAU * freq) / rate)
  let s1 = 0
  let s2 = 0
  for (let i = 0; i < block.length; i++) {
    const s0 = block[i]! + c * s1 - s2
    s2 = s1
    s1 = s0
  }
  return Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2)
}

function bandPower(block: Float32Array, rate: number, freqs: readonly number[]): { total: number; centroid: number } {
  let total = 0
  let weighted = 0
  for (const f of freqs) {
    if (f >= rate / 2 * 0.95) continue
    const p = goertzel(block, rate, f)
    total += p
    weighted += p * f
  }
  return { total, centroid: total > 0 ? weighted / total : 0 }
}

const hann = new Map<number, Float32Array>()
function window(n: number): Float32Array {
  let w = hann.get(n)
  if (!w) {
    w = new Float32Array(n)
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((TAU * i) / Math.max(1, n - 1))
    hann.set(n, w)
  }
  return w
}

/** The features of one block of samples (about 25 ms) at a sample rate. */
export function analyseBlock(samples: ArrayLike<number>, rate: number): FrameFeatures {
  const n = samples.length
  if (n < 8) return { rms: 0, zcrHz: 0, f1: 0, f2: 0, low: 0, hi: 0 }
  const w = window(n)
  const block = new Float32Array(n)
  let sum = 0
  let crossings = 0
  for (let i = 0; i < n; i++) {
    const v = samples[i]!
    sum += v * v
    if (i > 0 && (v >= 0) !== (samples[i - 1]! >= 0)) crossings++
    block[i] = v * w[i]!
  }
  const low = bandPower(block, rate, F0_BAND).total
  const b1 = bandPower(block, rate, F1_BAND)
  const b2 = bandPower(block, rate, F2_BAND)
  const hi = bandPower(block, rate, HI_BAND).total
  const all = low + b1.total + b2.total + hi
  return {
    rms: Math.sqrt(sum / n),
    zcrHz: (crossings / 2) / (n / rate),
    f1: b1.centroid,
    f2: b2.centroid,
    low: all > 0 ? (low + b1.total) / all : 0,
    hi: all > 0 ? hi / all : 0,
  }
}

/** The viseme a voiced or fricative frame of these features calls for (the decision tree; energy is decided by the caller). */
export function classify(f: FrameFeatures): Viseme {
  if (f.zcrHz > 3200 && f.hi > 0.4) return 'ss'
  if (f.f2 < 1300 && f.f1 < 720) return 'oo'
  if (f.f2 > 2050 && f.f1 < 600) return 'ee'
  if (f.f1 >= 740) return 'ah'
  return 'eh'
}

function level(rms: number, loud: number): number {
  const r = rms / Math.max(loud, 1e-9)
  return r < 0.2 ? 1 : r < 0.5 ? 2 : 3
}

/** Block-average the samples down to about 16 kHz: formants live below 4 kHz and the filters cost per sample. */
function decimate(samples: ArrayLike<number>, rate: number): { data: Float32Array; rate: number } {
  const k = Math.max(1, Math.floor(rate / 16000))
  if (k === 1) return { data: Float32Array.from(samples as ArrayLike<number> as number[]), rate }
  const out = new Float32Array(Math.floor(samples.length / k))
  for (let i = 0; i < out.length; i++) {
    let s = 0
    for (let j = 0; j < k; j++) s += samples[i * k + j]!
    out[i] = s / k
  }
  return { data: out, rate: rate / k }
}

/** The most frequent label among the neighbours of frame i (a window of 2r + 1 frames); ties keep the frame's own. */
function mode(labels: readonly Viseme[], i: number, r: number): Viseme {
  const counts = new Map<Viseme, number>()
  for (let j = Math.max(0, i - r); j <= Math.min(labels.length - 1, i + r); j++) counts.set(labels[j]!, (counts.get(labels[j]!) ?? 0) + 1)
  let best = labels[i]!
  let n = counts.get(best) ?? 0
  for (const [v, c] of counts) if (c > n) { best = v; n = c }
  return best
}

/** Visemes for mono samples (-1 to 1), one per 10 ms. */
export function estimateVisemes(samples: ArrayLike<number>, sampleRate: number, opts: EstimateOptions = {}): VisemeFrame[] {
  const { data, rate } = decimate(samples, sampleRate)
  const frames = Math.min(opts.maxFrames ?? 30 * 60 * 100, Math.ceil((data.length / rate) * 1000 / FRAME_MS))
  const half = Math.round(rate * 0.0125)
  const feats: FrameFeatures[] = []
  for (let i = 0; i < frames; i++) {
    const centre = Math.round((i * FRAME_MS + FRAME_MS / 2) * rate / 1000)
    const from = Math.max(0, centre - half)
    const to = Math.min(data.length, centre + half)
    feats.push(analyseBlock(data.subarray(from, to), rate))
  }
  const sorted = feats.map((f) => f.rms).sort((a, b) => a - b)
  const loud = sorted[Math.floor(sorted.length * 0.95)] ?? 0
  const floor = opts.floor ?? Math.max(0.003, loud * 0.08)
  let labels: Viseme[] = feats.map((f) => (f.rms < floor ? 'rest' : classify(f)))
  // A dip of energy inside speech is the lips closing (b, m, p): the frame is much quieter than both sides 40 ms out.
  const voiced = (i: number): boolean => i >= 0 && i < feats.length && labels[i] !== 'rest'
  const closed = new Set<number>()
  for (let i = 4; i < feats.length - 4; i++) {
    const f = feats[i]!
    if (labels[i] === 'rest' || !voiced(i - 4) || !voiced(i + 4)) continue
    if (f.rms < Math.min(feats[i - 4]!.rms, feats[i + 4]!.rms) * 0.45 && f.rms < loud * 0.5) closed.add(i)
  }
  labels = labels.map((_, i) => mode(labels, i, 2))
  for (const i of closed) labels[i] = 'mbp'
  return labels.map((viseme, i) => ({ viseme, level: viseme === 'rest' || viseme === 'mbp' ? 0 : level(feats[i]!.rms, loud) }))
}

/** One frame as one printable character: '0' + viseme * 4 + level. */
export function encodeFrame(f: VisemeFrame): string {
  return String.fromCharCode(48 + VISEMES.indexOf(f.viseme) * 4 + Math.max(0, Math.min(3, f.level)))
}

export function encode(frames: readonly VisemeFrame[]): string {
  return frames.map(encodeFrame).join('')
}

const REST: VisemeFrame = { viseme: 'rest', level: 0 }

export function decodeFrame(code: number): VisemeFrame {
  const n = code - 48
  if (!(n >= 0 && n < VISEMES.length * 4)) return REST
  return { viseme: VISEMES[Math.floor(n / 4)]!, level: n % 4 }
}

export function decode(text: string): VisemeFrame[] {
  return Array.from({ length: text.length }, (_, i) => decodeFrame(text.charCodeAt(i)))
}

/**
 * Visemes from the legacy 25-frames-a-second loudness levels ("0".."3", ai.json before 0.5.0): every sound is an open
 * "ah" of that loudness, resampled to 10 ms frames.
 */
export function fromLevels(levels: string, fps: number, frameCount = Math.floor((levels.length / fps) * 1000 / FRAME_MS)): string {
  let out = ''
  for (let i = 0; i < frameCount; i++) {
    const c = levels.charCodeAt(Math.floor(((i * FRAME_MS) / 1000) * fps)) - 48
    out += encodeFrame(c > 0 && c <= 3 ? { viseme: 'ah', level: c } : REST)
  }
  return out
}

/**
 * The live estimator for a microphone (the studio's avatar): feed it blocks of time-domain samples as they arrive and
 * it answers the viseme of each, with the same rules as the offline analysis and a running estimate of the loud end.
 */
export class LiveVisemes {
  private loud = 0.05
  private history: number[] = []

  constructor(private readonly rate: number) {}

  push(block: ArrayLike<number>): VisemeFrame {
    const { data, rate } = decimate(block, this.rate)
    const f = analyseBlock(data, rate)
    // The loud end rises fast and falls slowly, so a quiet room does not make every breath a shout.
    this.loud = f.rms > this.loud ? this.loud * 0.7 + f.rms * 0.3 : this.loud * 0.9995 + f.rms * 0.0005
    const floor = Math.max(0.003, this.loud * 0.08)
    this.history.push(f.rms)
    if (this.history.length > 6) this.history.shift()
    if (f.rms < floor) return REST
    const viseme = classify(f)
    const before = this.history[0] ?? f.rms
    if (this.history.length === 6 && f.rms < before * 0.45 && f.rms < this.loud * 0.5) return { viseme: 'mbp', level: 0 }
    return { viseme, level: level(f.rms, this.loud) }
  }
}

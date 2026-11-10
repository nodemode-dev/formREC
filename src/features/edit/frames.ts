/**
 * Picking a thumbnail (R2-20): among candidate frames (small greyscale images), the one that is sharp, not blank, and
 * most like the recording as a whole. Pure, so it is tested on made-up frames.
 */

export interface FrameScore { index: number; sharpness: number; contrast: number; typical: number; score: number }

function histogram(px: Uint8Array): Float64Array {
  const bins = new Float64Array(16)
  for (const v of px) bins[v >> 4]! += 1
  for (let i = 0; i < 16; i++) bins[i]! /= px.length || 1
  return bins
}

/** Variance of the 4-neighbour Laplacian: high for crisp edges, low for blur and flat frames. */
export function sharpness(px: Uint8Array, w: number, h: number): number {
  let sum = 0
  let sq = 0
  let n = 0
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      const lap = 4 * px[i]! - px[i - 1]! - px[i + 1]! - px[i - w]! - px[i + w]!
      sum += lap
      sq += lap * lap
      n++
    }
  }
  if (n === 0) return 0
  const mean = sum / n
  return sq / n - mean * mean
}

function stddev(px: Uint8Array): number {
  let sum = 0
  let sq = 0
  for (const v of px) { sum += v; sq += v * v }
  const mean = sum / (px.length || 1)
  return Math.sqrt(Math.max(0, sq / (px.length || 1) - mean * mean))
}

export function scoreFrames(frames: readonly Uint8Array[], w: number, h: number): FrameScore[] {
  if (frames.length === 0) return []
  const hists = frames.map(histogram)
  const mean = new Float64Array(16)
  for (const hist of hists) for (let i = 0; i < 16; i++) mean[i]! += hist[i]! / hists.length
  const raw = frames.map((px, index) => {
    let dist = 0
    for (let i = 0; i < 16; i++) dist += Math.abs(hists[index]![i]! - mean[i]!)
    return { index, sharpness: sharpness(px, w, h), contrast: stddev(px), typical: 1 - dist / 2 }
  })
  const maxSharp = Math.max(...raw.map((r) => r.sharpness), 1e-9)
  return raw.map((r) => ({
    ...r,
    // A nearly flat frame (a black screen, a fade) is never the pick, however typical.
    score: r.contrast < 6 ? -1 : r.sharpness / maxSharp + 0.6 * r.typical + Math.min(1, r.contrast / 64) * 0.3,
  }))
}

export function pickFrame(frames: readonly Uint8Array[], w: number, h: number): number {
  const scores = scoreFrames(frames, w, h)
  let best = 0
  for (const s of scores) if (s.score > (scores[best]?.score ?? -Infinity)) best = s.index
  return best
}

/** Times on the edited timeline to look at: evenly spread, away from the first and last moments. */
export function candidateTimes(totalMs: number, count = 8): number[] {
  if (totalMs <= 0) return [0]
  const lo = totalMs * 0.05
  const hi = totalMs * 0.95
  return Array.from({ length: count }, (_, i) => Math.round(lo + ((hi - lo) * (i + 0.5)) / count))
}

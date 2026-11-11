/**
 * Compare what a step looked like when it was recorded with what it looks like now (wtdiff). Pure: no browser, no
 * files. A step is same, changed (with what changed: text, layout, appearance, page) or broken (the target is gone or
 * the action failed). The thresholds exist to ignore what is not a change: anti-aliasing and a clock that ticks.
 */
import type { Box, Fingerprint } from './fingerprint.js'

export type StepStatus = 'same' | 'changed' | 'broken'
export type Reason = 'text' | 'layout' | 'appearance' | 'page' | 'new-step' | 'target-missing' | 'action-failed'

/** What is kept of one step: at record time and again at each check. */
export interface StepSample {
  /** The address the page was at when the step began. */
  url: string
  fp?: Fingerprint
  /** The perceptual hash of the region's picture: 64 bits, 16 hex digits (dHash over 9x8 grey). */
  hash?: string
  /** The picture's colour on a 4x4 grid (R, G, B per tile: 48 numbers), for a change of colour the hash cannot see. */
  tiles?: number[]
}

export interface StepDiff {
  stepId: string
  status: StepStatus
  reasons: Reason[]
  /** Short sentences for a person: what the text was and is, how far a box moved. */
  details: string[]
  /** Bits that differ between the two picture hashes (0 to 64), when both exist. */
  distance?: number
  /** The mean difference per colour channel between the two pictures' tiles (0 to 255), when both exist. */
  colorDelta?: number
}

/** Hash bits that may differ before the picture counts as changed: anti-aliasing and a ticking digit move 0 to 3. */
export const HASH_BITS = 8
/** Mean colour difference per channel that counts as a change of look. */
export const COLOR_DELTA = 14
/** Pixels a box may move or resize by (a clock's width changing a neighbour) before the layout counts as changed. */
export const MOVE_PX = 12
/** Fraction a box may grow or shrink by. */
export const SIZE_RATIO = 0.12

const MONTHS = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*'

/**
 * Text with what changes by itself taken out: clock times, dates, "5 minutes ago", counters and long numbers become a
 * placeholder, white space is collapsed. A page that shows the time compares equal to itself a second later.
 */
export function normalizeText(text: string): string {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?\b/gi, '#')
    .replace(new RegExp(`\\b${MONTHS}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, 'gi'), '#')
    .replace(new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTHS}\\.?(?:,?\\s+\\d{4})?\\b`, 'gi'), '#')
    .replace(/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, '#')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s?[ap]\.?m\.?\b)?/gi, '#')
    .replace(/\b(?:an?|\d+)\s+(?:second|minute|hour|day|week|month|year)s?\s+ago\b/gi, '#')
    .replace(/\bjust now\b|\byesterday\b|\btoday\b|\btomorrow\b/gi, '#')
    .replace(/\d{5,}/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Bits that differ between two 16-digit hex hashes. */
export function hamming(a: string, b: string): number {
  if (a.length !== b.length) return 64
  let bits = 0
  for (let i = 0; i < a.length; i += 1) {
    let x = Number.parseInt(a[i]!, 16) ^ Number.parseInt(b[i]!, 16)
    if (Number.isNaN(x)) return 64
    while (x > 0) {
      bits += x & 1
      x >>= 1
    }
  }
  return bits
}

/** Mean absolute difference per channel between two tile lists. */
export function tileDelta(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 255
  let sum = 0
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i]! - b[i]!)
  return sum / a.length
}

function pathOf(url: string): string {
  try {
    const u = new URL(url)
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
  } catch {
    return url
  }
}

function words(text: string): string[] {
  return text.split(' ').filter(Boolean)
}

/** "added: a, b; removed: c" for two texts, a few words each. */
export function wordDiff(before: string, after: string): string {
  const a = new Set(words(before))
  const b = new Set(words(after))
  const added = [...b].filter((w) => !a.has(w)).slice(0, 4)
  const removed = [...a].filter((w) => !b.has(w)).slice(0, 4)
  return [added.length ? `added ${added.map((w) => `"${w}"`).join(', ')}` : '', removed.length ? `removed ${removed.map((w) => `"${w}"`).join(', ')}` : ''].filter(Boolean).join('; ')
}

function moved(a: Box, b: Box): string | undefined {
  const dx = Math.abs(a.x - b.x)
  const dy = Math.abs(a.y - b.y)
  const grew = (p: number, q: number): boolean => Math.abs(p - q) > MOVE_PX && Math.abs(p - q) / Math.max(p, q, 1) > SIZE_RATIO
  if (dx > MOVE_PX || dy > MOVE_PX) return `moved ${dx} px across and ${dy} px down`
  if (grew(a.width, b.width) || grew(a.height, b.height)) return `resized from ${a.width}x${a.height} to ${b.width}x${b.height}`
  return undefined
}

function skeleton(s: string): string[] {
  return s.split(/[(),]/).filter(Boolean)
}

/** The tags added and removed between two skeletons, as counts by tag. */
function structureDiff(before: string, after: string): string {
  const count = (list: string[]): Map<string, number> => list.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map<string, number>())
  const a = count(skeleton(before))
  const b = count(skeleton(after))
  const parts: string[] = []
  for (const [tag, n] of b) if (n > (a.get(tag) ?? 0)) parts.push(`${n - (a.get(tag) ?? 0)} ${tag} added`)
  for (const [tag, n] of a) if (n > (b.get(tag) ?? 0)) parts.push(`${n - (b.get(tag) ?? 0)} ${tag} removed`)
  return parts.slice(0, 4).join(', ')
}

export interface Now extends StepSample {
  /** Whether the step's target was found. */
  found: boolean
  /** Why the step's action failed, when it did. */
  error?: string
}

export function compareStep(stepId: string, before: StepSample | undefined, now: Now): StepDiff {
  if (now.error) return { stepId, status: 'broken', reasons: ['action-failed'], details: [`the step failed: ${now.error}`] }
  if (!now.found) return { stepId, status: 'broken', reasons: ['target-missing'], details: ['the element this step points at is not on the page'] }
  if (!before || !before.fp || !now.fp) {
    return { stepId, status: 'changed', reasons: ['new-step'], details: ['there is nothing recorded for this step to compare with'] }
  }
  const reasons: Reason[] = []
  const details: string[] = []
  const a = before.fp
  const b = now.fp
  // The surroundings count only for a step about the whole page: for an element, a neighbour that went is that
  // neighbour's step to report (its own target is missing), and the element's box and picture show a real shift.
  const wholePage = a.tag === 'body' || a.tag === 'html'
  const ta = normalizeText(a.text)
  const tb = normalizeText(b.text)
  if (!wholePage && (a.role !== b.role || normalizeText(a.name) !== normalizeText(b.name) || ta !== tb)) {
    reasons.push('text')
    const long = ta.length > 60 || tb.length > 60
    const what = ta !== tb ? (long ? `the text changed: ${wordDiff(ta, tb) || 'reworded'}` : `text "${ta}" is now "${tb}"`) : `name "${a.name.slice(0, 60)}" (${a.role || a.tag}) is now "${b.name.slice(0, 60)}" (${b.role || b.tag})`
    details.push(what)
  }
  const ra = normalizeText(a.regionText)
  const rb = normalizeText(b.regionText)
  if (wholePage && ra !== rb) {
    if (!reasons.includes('text')) reasons.push('text')
    const diff = wordDiff(ra, rb)
    if (diff) details.push(`on the page: ${diff}`)
  }
  if (wholePage && a.structure !== b.structure) {
    const shape = structureDiff(a.structure, b.structure)
    reasons.push('layout')
    details.push(`structure changed${shape ? `: ${shape}` : ''}`)
  }
  const shift = moved(a.box, b.box)
  if (shift) {
    if (!reasons.includes('layout')) reasons.push('layout')
    details.push(`the element ${shift}`)
  }
  if (pathOf(before.url) !== pathOf(now.url)) {
    reasons.push('page')
    details.push(`the page was ${pathOf(before.url)} and is now ${pathOf(now.url)}`)
  }
  const distance = before.hash && now.hash ? hamming(before.hash, now.hash) : undefined
  const colorDelta = before.tiles && now.tiles ? tileDelta(before.tiles, now.tiles) : undefined
  if (reasons.length === 0 && ((distance ?? 0) > HASH_BITS || (colorDelta ?? 0) > COLOR_DELTA)) {
    reasons.push('appearance')
    details.push(`it looks different (${distance ?? 0} of 64 picture bits, colour off by ${Math.round(colorDelta ?? 0)})`)
  }
  return {
    stepId,
    status: reasons.length === 0 ? 'same' : 'changed',
    reasons,
    details,
    ...(distance !== undefined ? { distance } : {}),
    ...(colorDelta !== undefined ? { colorDelta: Math.round(colorDelta * 10) / 10 } : {}),
  }
}

/** The whole walkthrough's state from its steps: any broken step is broken, any changed one makes it stale. */
export function overall(diffs: readonly Pick<StepDiff, 'status'>[]): 'fresh' | 'stale' | 'broken' {
  if (diffs.some((d) => d.status === 'broken')) return 'broken'
  return diffs.some((d) => d.status === 'changed') ? 'stale' : 'fresh'
}

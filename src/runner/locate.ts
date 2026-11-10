import type { Locator, Page } from 'playwright'
import type { Target } from '../model/walkthrough.js'

/**
 * The element a target names (the first match, or the nth). Selector wins, then testId, role, label, placeholder,
 * then text.
 */
export function locate(page: Page, target: Target): Locator {
  const exact = target.exact === true
  let found: Locator
  if (target.selector) found = page.locator(target.selector)
  else if (target.testId) found = page.getByTestId(target.testId)
  else if (target.role) {
    const role = target.role as Parameters<Page['getByRole']>[0]
    found = page.getByRole(role, target.name ? { name: target.name, exact } : {})
  } else if (target.label) found = page.getByLabel(target.label, { exact })
  else if (target.placeholder) found = page.getByPlaceholder(target.placeholder, { exact })
  else found = page.getByText(target.text ?? '', { exact })
  return target.nth ? found.nth(target.nth) : found.first()
}

/** Resolve url against baseUrl; only http and https are opened. */
export function resolveUrl(url: string, baseUrl?: string): string {
  const resolved = new URL(url, baseUrl)
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error(`formrec only opens http and https pages, not ${resolved.protocol}`)
  }
  return resolved.toString()
}

export const WORDS_PER_MINUTE = 150
export const MIN_HOLD_MS = 1200

/**
 * How long to hold on a step so a viewer can read (or hear) what it says. The walkthrough's pace may change the
 * reading speed and the shortest hold.
 */
export function readingMs(say: string, holdMs?: number, pace?: { wordsPerMinute?: number; minHoldMs?: number }): number {
  const words = say.trim() === '' ? 0 : say.trim().split(/\s+/).length
  const reading = Math.round((words / (pace?.wordsPerMinute ?? WORDS_PER_MINUTE)) * 60_000)
  return Math.max(holdMs ?? 0, reading, words === 0 ? 0 : (pace?.minHoldMs ?? MIN_HOLD_MS))
}

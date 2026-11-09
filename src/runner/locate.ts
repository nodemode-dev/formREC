import type { Locator, Page } from 'playwright'
import type { Target } from '../model/walkthrough.js'

/** The first element a target names. Selector wins, then role, then text. */
export function locate(page: Page, target: Target): Locator {
  if (target.selector) return page.locator(target.selector).first()
  if (target.role) {
    const role = target.role as Parameters<Page['getByRole']>[0]
    return page.getByRole(role, target.name ? { name: target.name } : {}).first()
  }
  return page.getByText(target.text ?? '').first()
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

/** How long to hold on a step so a viewer can read (or hear) what it says. */
export function readingMs(say: string, holdMs?: number): number {
  const words = say.trim() === '' ? 0 : say.trim().split(/\s+/).length
  const reading = Math.round((words / WORDS_PER_MINUTE) * 60_000)
  return Math.max(holdMs ?? 0, reading, words === 0 ? 0 : MIN_HOLD_MS)
}

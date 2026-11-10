/**
 * The Freshness panel's logic without the DOM: the shapes the wtdiff routes answer with (src/features/wtdiff/index.ts)
 * and the words the panel shows for them. Pure, so tests can check it in node.
 */
export type StepStatus = 'same' | 'changed' | 'broken'
export type Overall = 'fresh' | 'stale' | 'broken'

export interface CheckStep { stepId: string; status: StepStatus; reasons: string[]; details: string[]; shot?: string }
export interface Check { at: string; status: Overall; head?: string; steps: CheckStep[] }
export interface VersionInfo { n: number; at: string; dir: string; steps: 'all' | string[]; durationMs: number }
export interface Summary {
  baseline: boolean
  check: Check | null
  schedule: { mode: 'off' | 'daily' | 'head'; lastRunAt?: string; lastError?: string }
  versions: VersionInfo[]
  steps: { stepId: string; shot?: string }[]
}

export const STATE_WORDS: Record<Overall | 'unchecked', string> = { fresh: 'Current', stale: 'Out of date', broken: 'Broken', unchecked: 'Not checked' }
export const STEP_WORDS: Record<StepStatus | 'unchecked', string> = { same: 'Same', changed: 'Changed', broken: 'Broken', unchecked: '' }

const REASON_WORDS: Record<string, string> = {
  text: 'the text changed',
  layout: 'the layout changed',
  appearance: 'it looks different',
  page: 'it is on another page',
  'new-step': 'there is nothing recorded to compare with',
  'target-missing': 'the element is gone',
  'action-failed': 'the step failed',
}

/** A step's reasons as one short sentence: the details the check wrote, else the words for its reasons. */
export function whyText(step: CheckStep | undefined): string {
  if (!step || step.status === 'same') return ''
  const detail = step.details.join('; ')
  if (detail) return detail
  return step.reasons.map((r) => REASON_WORDS[r] ?? r).join(', ')
}

export function stateOf(check: Check | null): Overall | 'unchecked' {
  return check ? check.status : 'unchecked'
}

/** The line under the head: when it was checked, the version, the schedule's note. */
export function infoLine(summary: Summary, updatedAt: string | undefined, version: number | undefined, when: (iso: string) => string): string {
  const parts = [
    summary.check ? `Checked ${when(summary.check.at)}` : 'Not checked yet',
    version && version > 1 ? `Version ${version}${updatedAt ? `, updated ${when(updatedAt)}` : ''}` : '',
    summary.schedule.lastError ? `The last scheduled check could not run: ${summary.schedule.lastError}` : '',
  ].filter(Boolean)
  return `${parts.join('. ')}.`
}

/** Which steps a "Re-record changed" would record: the ones the last check found not the same. */
export function changedIds(check: Check | null): string[] {
  return (check?.steps ?? []).filter((s) => s.status !== 'same').map((s) => s.stepId)
}

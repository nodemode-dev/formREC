/**
 * The handlers behind `formrec check`, `formrec rerecord`, the MCP tools formrec_walkthrough_check and
 * formrec_walkthrough_rerecord, and the wtdiff routes. Plain values in, plain values out; errors carry a readable
 * message. Kept apart from the transports so they can be tested.
 */
import { allowedRoots } from '../anchors/codebase.js'
import { loadWalkthrough } from '../mcp/tools.js'
import type { Step } from '../model/walkthrough.js'
import type { Library } from '../store/library.js'
import { checkWalkthrough, type CheckReport } from './check.js'
import { rerecord, savedWalkthrough, type RerecordResult } from './rerecord.js'
import { readWtdiff, type Wtdiff } from './store.js'

export interface WtdiffDeps {
  library: Library
  allowedRoots?: readonly string[]
  /** The player's base URL, for links (a function is asked on every call). */
  playerBase?: string | (() => Promise<string | undefined>)
}

export interface Hooks {
  onStep?: (index: number, total: number, step: Step) => void
  signal?: AbortSignal
}

const baseOf = async (deps: WtdiffDeps): Promise<string | undefined> => (typeof deps.playerBase === 'function' ? deps.playerBase() : deps.playerBase)

export interface CheckInput {
  walkthrough?: unknown
  file?: string
  /** Check this recording (its saved walkthrough when none is passed). */
  recording?: string
  /** Check another address than the walkthrough's (a staging site). */
  baseUrl?: string
}

export async function checkTool(deps: WtdiffDeps, input: CheckInput, hooks: Hooks = {}): Promise<CheckReport & { player?: string; text: string }> {
  const roots = deps.allowedRoots ?? allowedRoots([])
  const loaded = input.walkthrough !== undefined || input.file ? await loadWalkthrough(input, roots) : input.recording ? await savedWalkthrough(deps.library, input.recording) : undefined
  if (!loaded) throw new Error('pass a walkthrough object, a walkthrough file, or the id of a recording to check')
  const walk = input.baseUrl ? { ...loaded, baseUrl: input.baseUrl } : loaded
  const report = await checkWalkthrough(walk, { library: deps.library, recordingId: input.recording, allowedRoots: roots, signal: hooks.signal, onStep: hooks.onStep })
  const base = await baseOf(deps)
  return { ...report, ...(base ? { player: `${base}#/f/${report.recordingId}` } : {}), text: describe(report) }
}

/** The report as lines a person or an agent reads. */
export function describe(report: CheckReport): string {
  const head = report.status === 'fresh' ? 'Every step is the same as when it was recorded.' : report.status === 'stale' ? 'Some steps look different from when they were recorded.' : 'Some steps are broken.'
  const lines = report.steps.filter((s) => s.status !== 'same').map((s) => `- ${s.stepId} (${s.title}): ${s.status}, ${s.reasons.join(', ')}${s.details.length > 0 ? `. ${s.details.join('; ')}` : ''}`)
  const next = report.status === 'fresh' ? [] : [`Record only those steps again with formrec_walkthrough_rerecord { recording: "${report.recordingId}" }.`]
  return [`${head} (${report.counts.same} same, ${report.counts.changed} changed, ${report.counts.broken} broken)`, ...lines, ...next].join('\n')
}

export interface RerecordInput {
  recording: string
  /** 'changed' (default): the steps the last check found changed or broken. 'all': the whole walkthrough. Or step ids. */
  steps?: 'changed' | 'all' | string[]
  /** An updated walkthrough to record from (same step ids to re-record only some steps). */
  walkthrough?: unknown
  file?: string
}

export async function rerecordTool(deps: WtdiffDeps, input: RerecordInput, hooks: Hooks = {}): Promise<RerecordResult & { player?: string }> {
  const roots = deps.allowedRoots ?? allowedRoots([])
  const walk = input.walkthrough !== undefined || input.file ? await loadWalkthrough(input, roots) : undefined
  const result = await rerecord(input.recording, { library: deps.library, steps: input.steps, walkthrough: walk, allowedRoots: roots, signal: hooks.signal, onStep: hooks.onStep })
  const base = await baseOf(deps)
  return { ...result, ...(base ? { player: `${base}#/f/${result.recording.id}` } : {}) }
}

/** What the player's Freshness panel needs. */
export async function summaryOf(library: Library, id: string): Promise<{
  baseline: boolean
  check: Wtdiff['check'] | null
  schedule: Wtdiff['schedule']
  versions: Wtdiff['versions']
  steps: { stepId: string; shot?: string }[]
}> {
  const wt = await readWtdiff(library, id)
  return {
    baseline: Boolean(wt),
    check: wt?.check ?? null,
    schedule: wt?.schedule ?? { mode: 'off' },
    versions: wt?.versions ?? [],
    steps: (wt?.baseline.steps ?? []).map((s) => ({ stepId: s.stepId, ...(s.shot ? { shot: s.shot } : {}) })),
  }
}

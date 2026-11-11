/**
 * Record variants: one recording per value set, one after another, each from a copy of the walkthrough with that
 * set's values in (substitute.ts), through the same recorder as any walkthrough, so redaction, secrets and masking
 * are the recorder's. Every set is checked before the first recording starts. A variant that fails is reported and
 * the next one is recorded; cancelling stops the recording in progress (nothing of it is saved) and skips the rest.
 * A variant keeps `variantOf` (the source recording and the values, without the private ones) and its own
 * walkthrough.json, which the recorder wrote after substitution. The source is only ever read.
 *
 * The walkthrough with its variables is also kept beside a recording that was recorded with them
 * (<recording>/variants.json), because its saved walkthrough.json holds the defaults.
 */
import { z } from 'zod'
import { WalkthroughSchema, type Step, type Walkthrough } from '../model/walkthrough.js'
import type { Recording } from '../model/recording.js'
import { readSidecar, writeSidecar } from '../features/store.js'
import { recordWalkthrough, type RecordOptions } from '../runner/headless.js'
import type { Library } from '../store/library.js'
import { typedSecrets, scrubText } from '../runner/redact.js'
import { Masker } from '../runner/secrets.js'
import { savedWalkthrough } from '../wtdiff/rerecord.js'
import { MAX_VARIANTS, substitute, VariantError, type Substituted } from './substitute.js'
import type { ValueSet } from './values.js'

export const FEATURE_ID = 'variants'

const TemplateSchema = z.object({ walkthrough: WalkthroughSchema })

/** Keep the template of a recording made from a walkthrough that declares variables. */
export async function saveTemplate(library: Library, id: string, template: Walkthrough): Promise<void> {
  if (!template.variables || template.variables.length === 0) return
  await writeSidecar(library, id, FEATURE_ID, TemplateSchema, { walkthrough: template })
}

/** The walkthrough with its variables for a recording: the kept template, else the saved walkthrough. */
export async function templateOf(library: Library, id: string): Promise<Walkthrough> {
  const kept = await readSidecar(library, id, FEATURE_ID, TemplateSchema)
  if (kept) return kept.walkthrough
  const saved = await savedWalkthrough(library, id)
  return saved
}

export interface Declared {
  name: string
  default?: string
  description?: string
  private: boolean
}

export function declared(walk: Walkthrough): Declared[] {
  return (walk.variables ?? []).map((v) => ({
    name: v.name,
    ...(v.default !== undefined ? { default: v.default } : {}),
    ...(v.description !== undefined ? { description: v.description } : {}),
    private: v.private === true,
  }))
}

export interface VariantResult {
  index: number
  ok: boolean
  /** The new recording's id. */
  id?: string
  title?: string
  /** The values that may be shown (not the private ones). */
  values: Record<string, string>
  error?: string
  failedSteps?: string[]
}

export type VariantProgress =
  | { state: 'checked'; total: number }
  | { state: 'start'; index: number; total: number; title: string }
  | { state: 'step'; index: number; total: number; step: number; steps: number; title: string }
  | { state: 'done' | 'failed'; index: number; total: number; result: VariantResult }

export interface VariantsOptions extends Pick<RecordOptions, 'library' | 'headed' | 'browser' | 'allowedRoots' | 'env' | 'deadlineMs' | 'now' | 'autoRedact' | 'quality'> {
  /** The recording the walkthrough came from, when it did. */
  sourceId?: string
  signal?: AbortSignal
  onProgress?: (progress: VariantProgress) => void
  record?: typeof recordWalkthrough
}

export interface VariantsResult {
  results: VariantResult[]
  cancelled: boolean
  total: number
}

/** Check every set against the template; throws naming the variant that is wrong. Nothing is recorded. */
export function checkSets(template: Walkthrough, sets: readonly ValueSet[]): Substituted[] {
  if (!template.variables || template.variables.length === 0) throw new VariantError('this walkthrough declares no variables ("variables": [{"name": ...}])')
  if (sets.length === 0) throw new VariantError('there are no value sets to record')
  if (sets.length > MAX_VARIANTS) throw new VariantError(`${sets.length} variants asked for; a call records at most ${MAX_VARIANTS}`)
  return sets.map((set, i) => {
    try {
      return substitute(template, set)
    } catch (error) {
      throw new VariantError(`variant ${i + 1}: ${(error as Error).message}`)
    }
  })
}

/** Masks what is said back about a variant: private values, and any value that looks like a key or a card. */
function replyMasker(one: Substituted): Masker {
  const looksSecret = [...one.values.values()].filter((v) => scrubText(v) !== v)
  return new Masker([...typedSecrets(one.walkthrough), ...looksSecret, ...one.privateValues])
}

export async function recordVariants(template: Walkthrough, sets: readonly ValueSet[], opts: VariantsOptions): Promise<VariantsResult> {
  const prepared = checkSets(template, sets)
  const record = opts.record ?? recordWalkthrough
  const total = prepared.length
  const say = (p: VariantProgress): void => {
    try {
      opts.onProgress?.(p)
    } catch {
      // progress is cosmetic
    }
  }
  say({ state: 'checked', total })
  const results: VariantResult[] = []
  let cancelled = false
  for (const [index, one] of prepared.entries()) {
    if (opts.signal?.aborted) {
      cancelled = true
      break
    }
    const masker = replyMasker(one)
    const shown = masker.json(one.publicValues)
    say({ state: 'start', index, total, title: masker.text(one.walkthrough.title) })
    try {
      const rec = await record(one.walkthrough, {
        library: opts.library,
        headed: opts.headed,
        browser: opts.browser,
        allowedRoots: opts.allowedRoots,
        env: opts.env,
        deadlineMs: opts.deadlineMs,
        now: opts.now,
        autoRedact: opts.autoRedact,
        quality: opts.quality,
        signal: opts.signal,
        onStep: (step: number, steps: number, s: Step) => say({ state: 'step', index, total, step, steps, title: masker.text(s.title) }),
      })
      const kept = await keepOrigin(opts.library, rec, opts.sourceId, shown)
      const result: VariantResult = {
        index,
        ok: true,
        id: kept.id,
        title: masker.text(kept.title),
        values: shown,
        ...(kept.chapters.some((c) => c.error) ? { failedSteps: kept.chapters.filter((c) => c.error).map((c) => c.stepId) } : {}),
      }
      results.push(result)
      say({ state: 'done', index, total, result })
    } catch (error) {
      if (opts.signal?.aborted) {
        cancelled = true
        break
      }
      const result: VariantResult = { index, ok: false, values: shown, error: masker.text((error as Error).message) }
      results.push(result)
      say({ state: 'failed', index, total, result })
    }
  }
  return { results, cancelled, total }
}

async function keepOrigin(library: Library, rec: Recording, sourceId: string | undefined, values: Record<string, string>): Promise<Recording> {
  return library.save({ ...rec, variantOf: { ...(sourceId ? { id: sourceId } : {}), values } })
}

/** The variants recorded from a recording, newest first. */
export async function variantsOf(library: Library, sourceId: string): Promise<{ id: string; title: string; createdAt: string; values: Record<string, string> }[]> {
  const all = await library.list()
  return all
    .filter((r) => r.variantOf?.id === sourceId)
    .map((r) => ({ id: r.id, title: r.title, createdAt: r.createdAt, values: r.variantOf!.values }))
}

/**
 * The handler behind `formrec variants`, the MCP tool formrec_variants and the Variants panel's routes: a walkthrough
 * (an object, a file, or the walkthrough kept with a recording) and value sets (inline, or a JSON or CSV file) in, the
 * variants recorded one after another out. Kept apart from the transports so it can be tested.
 */
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'
import { allowedRoots, confineRoot } from '../anchors/codebase.js'
import { looksSecret } from '../anchors/resolve.js'
import { loadWalkthrough, resolvePlayerBase, type PlayerBase } from '../mcp/tools.js'
import type { Walkthrough } from '../model/walkthrough.js'
import type { Library } from '../store/library.js'
import { recordVariants, templateOf, type VariantProgress, type VariantsOptions, type VariantsResult } from './run.js'
import { VariantError } from './substitute.js'
import { parseValues, valuesFrom, VALUES_MAX_BYTES, type ValueSet } from './values.js'

export interface VariantsDeps {
  library: Library
  allowedRoots?: readonly string[]
  playerBase?: PlayerBase
  /** Recorder options passed through (tests). */
  record?: VariantsOptions['record']
  browser?: VariantsOptions['browser']
  env?: NodeJS.ProcessEnv
}

export interface VariantsInput {
  walkthrough?: unknown
  file?: string
  /** Use the walkthrough kept with this recording; the variants are linked to it. */
  recording?: string
  /** Value sets: an array, or JSON or CSV text. */
  values?: unknown
  /** Or a JSON or CSV file inside the allowed folders. */
  valuesFile?: string
  headed?: boolean
}

export interface VariantsHooks {
  onProgress?: (progress: VariantProgress) => void
  signal?: AbortSignal
}

/** The walkthrough with its variables, and the recording it came from when it came from one. */
export async function loadTemplate(deps: Pick<VariantsDeps, 'library' | 'allowedRoots'>, input: Pick<VariantsInput, 'walkthrough' | 'file' | 'recording'>): Promise<{ template: Walkthrough; sourceId?: string }> {
  if (input.recording && input.walkthrough === undefined && !input.file) {
    if (!(await deps.library.get(input.recording))) throw new VariantError(`no recording ${input.recording}`)
    return { template: await templateOf(deps.library, input.recording), sourceId: input.recording }
  }
  const template = await loadWalkthrough(input, deps.allowedRoots ?? allowedRoots([]))
  return { template, ...(input.recording ? { sourceId: input.recording } : {}) }
}

/** A values file: a regular file inside the allowed folders, not a secret-looking name, at most 1 MiB. */
export async function readValuesFile(file: string, roots: readonly string[]): Promise<ValueSet[]> {
  const dir = await confineRoot(path.dirname(path.resolve(file)), roots)
  if (looksSecret(path.basename(file))) throw new VariantError(`${file} is not a values file formrec will read`)
  const handle = await open(path.join(dir, path.basename(file)), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch((error: NodeJS.ErrnoException) => {
    throw new VariantError(`cannot read ${file}: ${error.code ?? error.message}`)
  })
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new VariantError(`${file} is not a regular file`)
    if (info.size > VALUES_MAX_BYTES) throw new VariantError(`${file} is larger than ${VALUES_MAX_BYTES} bytes`)
    return parseValues(await handle.readFile('utf8'))
  } finally {
    await handle.close()
  }
}

export async function loadSets(deps: Pick<VariantsDeps, 'allowedRoots'>, input: Pick<VariantsInput, 'values' | 'valuesFile'>): Promise<ValueSet[]> {
  if (input.valuesFile) return readValuesFile(input.valuesFile, deps.allowedRoots ?? allowedRoots([]))
  if (input.values !== undefined) return valuesFrom(input.values)
  throw new VariantError('pass values (an array, JSON or CSV text) or a valuesFile')
}

export async function variantsTool(deps: VariantsDeps, input: VariantsInput, hooks: VariantsHooks = {}): Promise<VariantsResult & { source?: string; players: { id: string; player: string }[] }> {
  const { template, sourceId } = await loadTemplate(deps, input)
  const sets = await loadSets(deps, input)
  const done = await recordVariants(template, sets, {
    library: deps.library,
    sourceId,
    headed: input.headed,
    allowedRoots: deps.allowedRoots,
    browser: deps.browser,
    env: deps.env,
    record: deps.record,
    signal: hooks.signal,
    onProgress: hooks.onProgress,
  })
  const base = await resolvePlayerBase(deps.playerBase)
  return { ...done, ...(sourceId ? { source: sourceId } : {}), players: base ? done.results.filter((r) => r.id).map((r) => ({ id: r.id!, player: `${base}#/f/${r.id}` })) : [] }
}

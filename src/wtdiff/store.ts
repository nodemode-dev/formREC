/**
 * What the freshness check keeps per recording, in the wtdiff sidecar <data>/recordings/<id>/wtdiff.json and the step
 * pictures beside it (wtdiff-b-<step>.png when recorded, wtdiff-c-<step>.png when a check found the step different).
 *
 * - baseline: per step, the fingerprint, picture hash and picture the recording was made with;
 * - check: the last check's verdict per step and overall (fresh, stale, broken), and the git HEAD it ran at;
 * - versions: every earlier version of the recording a re-record kept (versions.ts), newest last;
 * - schedule: when to check by itself (off, daily, or when the codebase's git HEAD changes).
 */
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { Library } from '../store/library.js'
import { atomicWrite } from '../store/library.js'
import { readSidecar, writeSidecar } from '../features/store.js'
import type { Walkthrough } from '../model/walkthrough.js'
import { FingerprintSchema } from './fingerprint.js'
import type { Snapshot } from './snapshot.js'

export const FEATURE_ID = 'wtdiff'
export const STEP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

export const StoredStepSchema = z.object({
  stepId: z.string().regex(STEP_ID),
  url: z.string().max(2000),
  fp: FingerprintSchema.optional(),
  hash: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  tiles: z.array(z.number()).max(48).optional(),
  ignore: z.array(z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })).max(20).default([]),
  /** The picture's file name in the recording's folder. */
  shot: z.string().regex(/^wtdiff-b-[a-z0-9-]+\.png$/).optional(),
  width: z.number().optional(),
  height: z.number().optional(),
})
export type StoredStep = z.infer<typeof StoredStepSchema>

export const CheckStepSchema = z.object({
  stepId: z.string().regex(STEP_ID),
  status: z.enum(['same', 'changed', 'broken']),
  reasons: z.array(z.enum(['text', 'layout', 'appearance', 'page', 'new-step', 'target-missing', 'action-failed'])),
  details: z.array(z.string().max(400)).max(12),
  distance: z.number().optional(),
  colorDelta: z.number().optional(),
  /** The picture taken now, kept when the step is not the same. */
  shot: z.string().regex(/^wtdiff-c-[a-z0-9-]+\.png$/).optional(),
})
export type CheckStep = z.infer<typeof CheckStepSchema>

export const CheckSchema = z.object({
  at: z.string(),
  status: z.enum(['fresh', 'stale', 'broken']),
  /** The codebase's git HEAD when it was checked, for a walkthrough with code anchors. */
  head: z.string().optional(),
  steps: z.array(CheckStepSchema).max(200),
})
export type Check = z.infer<typeof CheckSchema>

export const VersionSchema = z.object({
  n: z.number().int().min(1),
  /** When this version was replaced. */
  at: z.string(),
  /** The folder inside the recording's folder that holds it. */
  dir: z.string().regex(/^versions\/v\d+$/),
  /** The steps re-recorded to make the next version, or 'all'. */
  steps: z.union([z.literal('all'), z.array(z.string())]),
  durationMs: z.number().min(0),
  files: z.array(z.string()).max(400),
})
export type Version = z.infer<typeof VersionSchema>

export const ScheduleSchema = z.object({
  mode: z.enum(['off', 'daily', 'head']).default('off'),
  lastRunAt: z.string().optional(),
  lastHead: z.string().optional(),
  /** Why the last scheduled check could not run (the site was down, the walkthrough was gone). */
  lastError: z.string().max(400).optional(),
})
export type Schedule = z.infer<typeof ScheduleSchema>

export const WtdiffSchema = z.object({
  v: z.literal(1).default(1),
  /** Which walkthrough this baseline belongs to: its title and step ids (see walkKey). */
  walkKey: z.string().regex(/^[0-9a-f]{64}$/),
  baseline: z.object({ at: z.string(), steps: z.array(StoredStepSchema).max(200) }),
  check: CheckSchema.optional(),
  versions: z.array(VersionSchema).max(200).default([]),
  schedule: ScheduleSchema.default({ mode: 'off' }),
})
export type Wtdiff = z.infer<typeof WtdiffSchema>

/** The identity of a walkthrough for finding its last recording: the title and the step ids in order. */
export function walkKey(walk: Pick<Walkthrough, 'title' | 'steps'>): string {
  return createHash('sha256').update(JSON.stringify([walk.title, walk.steps.map((s) => s.id)])).digest('hex')
}

export function readWtdiff(library: Library, id: string): Promise<Wtdiff | undefined> {
  return readSidecar(library, id, FEATURE_ID, WtdiffSchema)
}

export function writeWtdiff(library: Library, id: string, value: Wtdiff): Promise<Wtdiff> {
  return writeSidecar(library, id, FEATURE_ID, WtdiffSchema, value)
}

export const baselineShot = (stepId: string): string => `wtdiff-b-${stepId}.png`
export const checkShot = (stepId: string): string => `wtdiff-c-${stepId}.png`

/** Write a snapshot's picture beside the recording; the stored step names it. */
export async function storeSnapshot(library: Library, id: string, snap: Snapshot): Promise<StoredStep> {
  let shot: string | undefined
  if (snap.png) {
    shot = baselineShot(snap.stepId)
    await atomicWrite(path.join(library.folder(id), shot), snap.png)
  }
  return StoredStepSchema.parse({
    stepId: snap.stepId,
    url: snap.url,
    fp: snap.fp,
    hash: snap.hash,
    tiles: snap.tiles,
    ignore: snap.ignore,
    shot,
    width: snap.width,
    height: snap.height,
  })
}

/** The checked pictures a check wrote earlier, removed before a new check writes its own. */
export async function removeCheckShots(library: Library, id: string, check: Check | undefined): Promise<void> {
  for (const s of check?.steps ?? []) if (s.shot) await rm(path.join(library.folder(id), s.shot), { force: true })
}

/** The newest recording of an agent whose baseline belongs to this walkthrough. */
export async function findBaseline(library: Library, walk: Pick<Walkthrough, 'title' | 'steps'>): Promise<{ id: string; wt: Wtdiff } | undefined> {
  const key = walkKey(walk)
  for (const rec of await library.list()) {
    if (rec.source !== 'agent') continue
    const wt = await readWtdiff(library, rec.id).catch(() => undefined)
    if (wt?.walkKey === key) return { id: rec.id, wt }
  }
  return undefined
}

/** Ids of recordings the last check found not fresh, for the library's badge. */
export async function freshnessMap(library: Library): Promise<Record<string, 'stale' | 'broken'>> {
  const out: Record<string, 'stale' | 'broken'> = {}
  for (const rec of await library.list()) {
    if (rec.source !== 'agent') continue
    const wt = await readWtdiff(library, rec.id).catch(() => undefined)
    if (wt?.check && wt.check.status !== 'fresh') out[rec.id] = wt.check.status
  }
  return out
}

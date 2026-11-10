/**
 * Where features keep their data. Per recording: <data>/recordings/<id>/<featureId>.json, next to recording.json, so a
 * recording's folder (and its package) carries everything about it. Per feature: <data>/<featureId>/<name>.json.
 * Writes are atomic and private (0600 files, 0700 folders), like the library's. On a relay with a seal key every read and
 * write here goes through store/sealed.ts, so the files are sealed at rest.
 */
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'
import { atomicWrite, type Library } from '../store/library.js'
import { readText } from '../store/sealed.js'

const FEATURE_ID = /^[a-z][a-z0-9-]{0,30}$/
const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/

function check(pattern: RegExp, value: string, what: string): string {
  if (!pattern.test(value)) throw new Error(`not a ${what}: ${value}`)
  return value
}

/** The sidecar file of a feature inside a recording's folder. The recording id is checked by the library. */
export function sidecarPath(library: Library, recordingId: string, featureId: string): string {
  return path.join(library.folder(recordingId), `${check(FEATURE_ID, featureId, 'feature id')}.json`)
}

export async function readSidecar<T>(library: Library, recordingId: string, featureId: string, schema: z.ZodType<T>): Promise<T | undefined> {
  try {
    return schema.parse(JSON.parse(await readText(sidecarPath(library, recordingId, featureId))))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw new Error(`${featureId} data for ${recordingId} is unreadable: ${(error as Error).message}`)
  }
}

export async function writeSidecar<T>(library: Library, recordingId: string, featureId: string, schema: z.ZodType<T>, value: T): Promise<T> {
  const valid = schema.parse(value)
  await mkdir(library.folder(recordingId), { recursive: true, mode: 0o700 })
  await atomicWrite(sidecarPath(library, recordingId, featureId), `${JSON.stringify(valid, null, 2)}\n`)
  return valid
}

export async function removeSidecar(library: Library, recordingId: string, featureId: string): Promise<void> {
  await rm(sidecarPath(library, recordingId, featureId), { force: true })
}

/** A feature's own folder, <data>/<featureId>/, made private on first use. */
export async function featureDir(dataDir: string, featureId: string): Promise<string> {
  const dir = path.join(dataDir, check(FEATURE_ID, featureId, 'feature id'))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

export async function readFeatureJson<T>(dataDir: string, featureId: string, name: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const file = path.join(await featureDir(dataDir, featureId), `${check(NAME, name, 'file name')}.json`)
  try {
    return schema.parse(JSON.parse(await readText(file)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw new Error(`${featureId}/${name}.json is unreadable: ${(error as Error).message}`)
  }
}

export async function writeFeatureJson<T>(dataDir: string, featureId: string, name: string, schema: z.ZodType<T>, value: T): Promise<T> {
  const valid = schema.parse(value)
  const file = path.join(await featureDir(dataDir, featureId), `${check(NAME, name, 'file name')}.json`)
  await atomicWrite(file, `${JSON.stringify(valid, null, 2)}\n`)
  return valid
}

/**
 * Documents meets edit and the Noise filter: documents' Export takes noiseFilter and edit writes the "-clean" file,
 * and documents' export listing shows it next to the plain one (the listing's pattern knows the "-clean" name).
 * Real FFmpeg, a real app on port 0.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { ExportSchema } from '../src/features/documents/service.js'
import { noisyWebm } from './effects-noise-media.js'
import { tempDir } from './helpers.js'

const TOKEN = 'd'.repeat(40)
const ID = 'doc-noisy-2026-11-10-abc123'
let app: App
let base: string

const call = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

async function exportFile(body: Record<string, unknown>): Promise<string> {
  let job = await call(`/api/documents/export/${ID}`, 'POST', body)
  for (let i = 0; job.state === 'running' && i < 600; i++) {
    await new Promise((r) => setTimeout(r, 100))
    job = await call(`/api/documents/jobs/${job.job}`)
  }
  if (job.state !== 'done') throw new Error(job.error ?? 'the export did not finish')
  return job.file
}

beforeAll(async () => {
  const dir = await tempDir('formrec-doc-noise-')
  app = createApp({ dataDir: dir, token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'dist', 'web') })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const folder = await app.features.library.prepare(ID)
  await copyFile(await noisyWebm(dir, 'source', 4, 0.085), path.join(folder, 'video.webm'))
  await app.features.library.save({
    formrec: 1, id: ID, title: 'Noisy voice', summary: '', source: 'agent', createdAt: '2026-11-10T09:00:00.000Z', video: 'video.webm', durationMs: 4000,
    chapters: [{ stepId: 'x', title: 'X', say: 'A noisy voice', startMs: 0, endMs: 4000, code: [] }],
  })
}, 120_000)

afterAll(async () => {
  await app?.close()
})

describe('Export with the noise filter in documents', () => {
  it('takes noiseFilter in its export options, off unless asked', () => {
    expect(ExportSchema.parse({}).noiseFilter).toBe(false)
    expect(ExportSchema.parse({ format: 'm4a', noiseFilter: true }).noiseFilter).toBe(true)
    expect(ExportSchema.safeParse({ noiseFilter: 'yes' }).success).toBe(false)
  })

  it('writes the "-clean" file and lists it next to the plain one', async () => {
    const plain = await exportFile({ format: 'm4a' })
    const clean = await exportFile({ format: 'm4a', noiseFilter: true })
    expect(plain).toBe('edit-v0.m4a')
    expect(clean).toBe('edit-v0-clean.m4a')
    const listed = (await call(`/api/documents/exports/${ID}`)).files as string[]
    expect(listed).toEqual(expect.arrayContaining([plain, clean]))
  })
})

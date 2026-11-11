/**
 * Effects meets edit: the export dialog's "Apply noise filter" (R2-15). An export without it keeps the original sound;
 * with it the file has a lower noise floor, measured with FFmpeg's astats on real files, and it is a separate file that
 * a share or a download never picks. Real FFmpeg, a real app on port 0.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { noiseFloorDb, noisyWebm } from './effects-noise-media.js'
import { tempDir } from './helpers.js'

const TOKEN = 'n'.repeat(40)
const ID = 'noisy-voice-2026-11-10-abc123'
let app: App
let base: string
let dir: string

const call = async (p: string, method = 'GET', body?: unknown): Promise<any> => {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return res.json()
}

async function exportFile(body: Record<string, unknown>): Promise<string> {
  const job = await call(`/api/edit/${ID}/export`, 'POST', body)
  for (;;) {
    const r = await call(`/api/edit/-/jobs/${job.id}`)
    if (r.state === 'done') return path.join(app.features.library.folder(ID), r.file)
    if (r.state === 'failed') throw new Error(r.error)
    await new Promise((res) => setTimeout(res, 100))
  }
}

beforeAll(async () => {
  dir = await tempDir('formrec-noise-export-')
  app = createApp({ dataDir: dir, token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'dist', 'web') })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const folder = await app.features.library.prepare(ID)
  await copyFile(await noisyWebm(dir, 'source', 6, 0.085), path.join(folder, 'video.webm'))
  await app.features.library.save({
    formrec: 1, id: ID, title: 'Noisy voice', summary: '', source: 'agent', createdAt: '2026-11-10T09:00:00.000Z', video: 'video.webm', durationMs: 6000,
    chapters: [{ stepId: 'x', title: 'X', say: 'A noisy voice', startMs: 0, endMs: 6000, code: [] }],
  })
}, 120_000)

afterAll(async () => {
  await app?.close()
})

describe('Apply noise filter in the export dialog', () => {
  it('lowers the noise floor of the exported file, and leaves the plain export alone', async () => {
    const source = path.join(app.features.library.folder(ID), 'video.webm')
    const plain = await exportFile({ format: 'm4a' })
    const clean = await exportFile({ format: 'm4a', noiseFilter: true })
    expect(path.basename(plain)).toBe('edit-v0.m4a')
    expect(path.basename(clean)).toBe('edit-v0-clean.m4a')
    const floor = { source: noiseFloorDb(source), plain: noiseFloorDb(plain), clean: noiseFloorDb(clean) }
    console.log(`noise floor by astats RMS trough: source ${floor.source} dB, plain export ${floor.plain} dB, with Apply noise filter ${floor.clean} dB`)
    // White noise at 0.085 peak is about -26 dB RMS. The plain export keeps it: only the codecs move the trough (the
    // Vorbis source and the AAC export differ by about 4 dB), nowhere near what the filter does.
    expect(floor.source).toBeLessThan(-22)
    expect(floor.source).toBeGreaterThan(-34)
    expect(Math.abs(floor.plain - floor.source)).toBeLessThan(6)
    // The filter takes at least 8 dB more off the floor (measured: about 12 dB).
    expect(floor.clean).toBeLessThan(floor.plain - 8)
  }, 120_000)

  it('keeps the filtered file out of what a share or a download hands out', async () => {
    const info = await call(`/api/edit/${ID}`)
    expect(info.outputs.map((o: { file: string }) => o.file)).toEqual(expect.arrayContaining(['edit-v0.m4a', 'edit-v0-clean.m4a']))
    const sent = await exportFile({ format: 'm4a' })
    expect(path.basename(sent)).toBe('edit-v0.m4a')
  }, 120_000)

  it('gives a video export the same lower floor', async () => {
    const plain = await exportFile({ format: 'mp4', height: 360 })
    const clean = await exportFile({ format: 'mp4', height: 360, noiseFilter: true })
    expect(path.basename(clean)).toBe('edit-v0-360p-clean.mp4')
    expect(noiseFloorDb(clean)).toBeLessThan(noiseFloorDb(plain) - 8)
  }, 180_000)
})

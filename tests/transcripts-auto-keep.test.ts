/**
 * Automatic transcription (queued when a recording is saved) never replaces a transcript that arrived on its own,
 * such as the VTT a Zoom import brings in right after the video. Asked for by hand, it still transcribes again.
 */
import { describe, expect, it } from 'vitest'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { Queue } from '../src/features/transcripts/queue.js'
import type { Engine } from '../src/features/transcripts/engine.js'
import { readTranscript } from '../src/features/transcripts/store.js'
import { importTranscript } from '../src/features/transcripts/index.js'
import { tempDir } from './helpers.js'

const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nFrom the meeting\n'

async function setup(): Promise<{ library: Library; id: string }> {
  const library = new Library(await tempDir('formrec-auto-keep-'))
  const id = 'zoom-call'
  const folder = await library.prepare(id)
  await writeFile(path.join(folder, 'video.webm'), 'not read by the fake engine')
  await library.save({ formrec: 1, id, title: 'Zoom call', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', video: 'video.webm', tracks: [], durationMs: 4000, chapters: [] })
  return { library, id }
}

/** An engine that waits for `release` before it answers, so a transcript can arrive while it runs. */
function gatedEngine(): { engine: Engine; started: Promise<void>; release: () => void } {
  let release!: () => void
  let began!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const started = new Promise<void>((r) => { began = r })
  const engine: Engine = {
    name: 'fake',
    async transcribe(_media, _opts, onProgress) {
      began()
      await gate
      onProgress(1)
      return { language: 'en', words: [{ text: 'whisper', startMs: 0, endMs: 400 }, { text: 'words.', startMs: 400, endMs: 800 }] }
    },
  }
  return { engine, started, release }
}

describe('automatic transcription keeps a transcript that arrived', () => {
  it('keeps a VTT imported while the automatic job was running', async () => {
    const { library, id } = await setup()
    const { engine, started, release } = gatedEngine()
    const q = new Queue(library, library.dataDir, engine)
    const job = q.transcribe(id, { auto: true })
    await started
    await importTranscript(library, id, { text: VTT, format: 'vtt' })
    release()
    await q.idle()
    expect(job.state).toBe('done')
    expect(job.message).toBe('Kept the transcript that arrived while transcribing')
    const t = await readTranscript(library, id)
    expect(t?.engine).toBe('imported VTT')
    expect(t?.segments.map((s) => s.text)).toEqual(['From the meeting'])
  })

  it('does not start when the transcript is already there', async () => {
    const { library, id } = await setup()
    await importTranscript(library, id, { text: VTT, format: 'vtt' })
    let calls = 0
    const engine: Engine = { name: 'fake', async transcribe() { calls++; return { language: 'en', words: [] } } }
    const q = new Queue(library, library.dataDir, engine)
    const job = q.transcribe(id, { auto: true })
    await q.idle()
    expect(calls).toBe(0)
    expect(job.message).toBe('Kept the transcript it already has')
    expect((await readTranscript(library, id))?.engine).toBe('imported VTT')
  })

  it('transcribes again when asked by hand', async () => {
    const { library, id } = await setup()
    await importTranscript(library, id, { text: VTT, format: 'vtt' })
    const { engine, release } = gatedEngine()
    release()
    const q = new Queue(library, library.dataDir, engine)
    q.transcribe(id)
    await q.idle()
    expect((await readTranscript(library, id))?.words.map((w) => w.text)).toEqual(['whisper', 'words.'])
  })
})

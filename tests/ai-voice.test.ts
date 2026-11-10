/**
 * The synthesised voice-over with a stand-in text-to-speech engine on PATH (a script named flite that writes a WAV
 * header), so the test needs no real engine and never downloads one.
 */
import { describe, expect, it } from 'vitest'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { AiEngine } from '../src/features/ai/engine.js'
import { tempDir } from './helpers.js'

describe('ai voice-over', () => {
  it('speaks the script with the first local engine found and labels it', async () => {
    const bin = await tempDir('formrec-ai-bin-')
    await writeFile(path.join(bin, 'flite'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo flite-fake; exit 0; fi\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done\nprintf "RIFF0000WAVEfmt " > "$out"\n')
    await chmod(path.join(bin, 'flite'), 0o755)
    process.env['PATH'] = `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`
    const lib = new Library(await tempDir('formrec-ai-voice-'))
    await lib.save({ formrec: 1, id: 'v', title: 'V', summary: '', source: 'person', createdAt: '2026-11-10T00:00:00.000Z', durationMs: 5000, chapters: [{ stepId: 'a', title: 'A', say: 'Hello from the script.', startMs: 0, endMs: 5000, code: [] }] })
    const engine = new AiEngine({ library: lib, dataDir: lib.dataDir })
    const file = await engine.voice('v', 'A synthesised hello.')
    expect(file.voice).toMatchObject({ file: 'ai-voice.wav', engine: 'flite', script: 'A synthesised hello.' })
    const wav = path.join(lib.folder('v'), 'ai-voice.wav')
    expect((await readFile(wav, 'utf8')).startsWith('RIFF')).toBe(true)
    expect((await stat(wav)).mode & 0o777).toBe(0o600)
    expect((await engine.voice('v')).voice?.script).toBe('Hello from the script.')
  })
})

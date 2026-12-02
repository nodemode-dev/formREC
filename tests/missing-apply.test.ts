/**
 * The fix agent "missing"'s server items, across features where they cross:
 * - item 37: ai's suggested overlays applied land on annotate's own track (read back through GET /api/annotate/:id),
 *   and ai's Jira updates are parsed into work items (their creation through integrations is in missing-bugreport);
 * - item 35: the synthetic avatar's mouth levels from a real WAV the voice-over engine wrote;
 * - item 38: frames for Figma, a zip of PNGs that unzip to real images, with the README's honest note on link previews;
 * - item 42: formrec_guide carries the runner's full WALKTHROUGH_FORMAT.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmod, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { inflateRawSync } from 'node:zlib'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { has } from '../src/features/ai/media.js'
import { jiraUpdates, overlayItems } from '../src/features/ai/apply.js'
import { mouthLevels, readWav, WavError } from '../src/features/ai/avatar.js'
import { frameName, zip } from '../src/features/ai/figma.js'
import { GUIDE } from '../src/mcp/guide.js'
import { WALKTHROUGH_FORMAT } from '../src/runner/format-doc.js'
import { tempDir } from './helpers.js'

const TOKEN = 'a'.repeat(40)
let app: App
let base: string

async function call(method: string, p: string, body?: unknown): Promise<{ status: number; json: any; res: Response }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const clone = res.clone()
  return { status: res.status, json: await clone.json().catch(() => undefined), res }
}

/** A 16-bit mono WAV: silence, a loud tone, a quiet tone. */
function wav(rate = 8000): Buffer {
  const seconds = [0.4, 0.4, 0.4]
  const amps = [0, 0.8, 0.12]
  const samples: number[] = []
  seconds.forEach((s, k) => { for (let i = 0; i < s * rate; i++) samples.push(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * amps[k]! * 32767)) })
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2))
  const head = Buffer.alloc(44)
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8)
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22)
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34)
  head.write('data', 36); head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

/** The entries of a zip (stored or deflated). */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  let at = 0
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8)
    const size = buf.readUInt32LE(at + 18)
    const nameLen = buf.readUInt16LE(at + 26)
    const name = buf.toString('utf8', at + 30, at + 30 + nameLen)
    const body = buf.subarray(at + 30 + nameLen, at + 30 + nameLen + size)
    out.set(name, method === 8 ? inflateRawSync(body) : Buffer.from(body))
    at += 30 + nameLen + size
  }
  return out
}

beforeAll(async () => {
  app = createApp({ dataDir: await tempDir('formrec-apply-'), token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await call('PUT', '/api/ai/settings', { auto: [], provider: 'local' })
  const lib = app.features.library
  await lib.save({
    formrec: 1, id: 'tour', title: 'Billing tour', summary: '', source: 'agent', createdAt: '2026-11-10T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 3000,
    chapters: [
      { stepId: 'a', title: 'Open billing', say: 'Open the billing page.', startMs: 0, endMs: 1000, code: [] },
      { stepId: 'b', title: 'Fix: the total', say: 'We need to fix the rounding on the total.', startMs: 1000, endMs: 2000, code: [] },
      { stepId: 'c', title: 'Send it', say: 'Send the invoice to finance.', startMs: 2000, endMs: 3000, code: [] },
    ],
  })
  if (await has('ffmpeg')) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=3', '-c:v', 'libvpx', '-b:v', '200k', '-y', lib.file('tour', 'video.webm')])
}, 60_000)
afterAll(async () => { await app?.close() })

describe('item 37: apply ai overlays and Jira updates', () => {
  it('puts the suggested overlays on the annotate track, once', async () => {
    expect((await call('POST', '/api/ai/recordings/tour/apply', { kind: 'overlays' })).status).toBe(404)
    await call('POST', '/api/ai/recordings/tour/generate', { kinds: ['overlays', 'jira-updates'] })
    const applied = await call('POST', '/api/ai/recordings/tour/apply', { kind: 'overlays' })
    expect(applied.status).toBe(200)
    expect(applied.json.added).toBe(5)
    const track = await call('GET', '/api/annotate/tour')
    const ai = track.json.items.filter((i: any) => i.id.startsWith('ai-overlay-'))
    expect(ai).toHaveLength(5)
    expect(ai.every((i: any) => i.kind === 'text' && i.plate === true && i.endMs <= 3000)).toBe(true)
    expect(ai.map((i: any) => i.text)).toEqual(expect.arrayContaining(['Open billing', 'Fix: the total', 'Send it']))
    // Applying again replaces them (the same ids), never copies.
    await call('POST', '/api/ai/recordings/tour/apply', { kind: 'overlays' })
    expect((await call('GET', '/api/annotate/tour')).json.items.filter((i: any) => i.id.startsWith('ai-overlay-'))).toHaveLength(5)
  })

  it('lists the Jira updates it would create, and says when Jira is not connected', async () => {
    const plan = await call('GET', '/api/ai/recordings/tour/jira-updates')
    expect(plan.json.updates).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'We need to fix the rounding on the total.' })]))
    expect(plan.json.updates.every((u: any) => typeof u.atMs === 'number')).toBe(true)
    const refused = await call('POST', '/api/ai/recordings/tour/apply', { kind: 'jira-updates' })
    expect(refused.status).toBe(400)
    expect(refused.json.error).toContain('Jira is not connected')
    expect(jiraUpdates({ ai: 1, frames: [], outputs: { 'jira-updates': { text: 'Updates:\n- [1:02] Ship the beta\n* Update: Close APP-3\n- x', provider: 'person', at: '' } } }))
      .toEqual([{ title: 'Ship the beta', atMs: 62_000, line: '[1:02] Ship the beta' }, { title: 'Close APP-3', atMs: undefined, line: 'Update: Close APP-3' }])
    expect(overlayItems({ ai: 1, frames: [], outputs: { overlays: { text: '', items: [{ atMs: 9000, text: 'Late', kind: 'outro' }], provider: 'local', at: '' } } }, 3000)[0])
      .toMatchObject({ startMs: 2500, endMs: 3000, kind: 'text' })
  })
})

describe('item 35: the synthetic avatar', () => {
  it('reads mouth levels from the voice-over the engine wrote, and refuses without one', async () => {
    expect((await call('POST', '/api/ai/recordings/tour/avatar', { on: true })).status).toBe(404)
    const bin = await tempDir('formrec-avatar-bin-')
    const sample = path.join(bin, 'sample.wav')
    await writeFile(sample, wav())
    await writeFile(path.join(bin, 'flite'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo flite-fake; exit 0; fi\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done\ncp "${sample}" "$out"\n`)
    await chmod(path.join(bin, 'flite'), 0o755)
    const prev = process.env['PATH']
    const prevTts = process.env['FORMREC_TTS']
    process.env['PATH'] = `${bin}${path.delimiter}${prev ?? ''}`
    process.env['FORMREC_TTS'] = path.join(bin, 'flite')
    try {
      const { has: probe } = await import('../src/features/ai/media.js')
      expect(await probe('flite')).toBe(true) // nothing in this file asked for an engine before
      const voice = await call('POST', '/api/ai/recordings/tour/voice', { script: 'Hello.' })
      expect(voice.status).toBe(200)
      const on = await call('POST', '/api/ai/recordings/tour/avatar', { on: true })
      expect(on.status).toBe(200)
      expect(on.json.avatar).toMatchObject({ on: true, fps: 25, voiceAt: voice.json.voice.at })
      const levels = on.json.avatar.levels as string
      expect(levels.slice(0, 8)).toBe('00000000')
      expect(levels.slice(12, 18)).toMatch(/^[23]+$/)
      expect(levels.slice(-6)).toMatch(/^[01]+$/)
      const off = await call('POST', '/api/ai/recordings/tour/avatar', { on: false })
      expect(off.json.avatar.on).toBe(false)
    } finally {
      process.env['PATH'] = prev
      if (prevTts === undefined) delete process.env['FORMREC_TTS']
      else process.env['FORMREC_TTS'] = prevTts
    }
  })

  it('measures any integer PCM WAV and refuses what is not one', () => {
    const levels = mouthLevels(wav(16000))
    expect(levels).toHaveLength(30)
    expect(readWav(wav()).rate).toBe(8000)
    expect(() => readWav(Buffer.from('RIFF0000WAVEfmt '))).toThrow(WavError)
    expect(() => mouthLevels(Buffer.from('not audio'))).toThrow(WavError)
  })
})

describe('item 38: frames for Figma', () => {
  it('makes a zip of PNG frames named in order, with an honest README', async () => {
    if (!(await has('ffmpeg'))) return
    const got = await call('GET', '/api/ai/recordings/tour/figma')
    expect(got.status).toBe(200)
    expect(got.res.headers.get('content-type')).toBe('application/zip')
    expect(got.res.headers.get('content-disposition')).toContain('tour-figma-frames.zip')
    const files = unzip(Buffer.from(await got.res.arrayBuffer()))
    expect([...files.keys()]).toEqual(['01 Open billing.png', '02 Fix the total.png', '03 Send it.png', 'README.txt'])
    for (const [name, bytes] of files) if (name.endsWith('.png')) {
      expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG')
      expect(bytes.readUInt32BE(16)).toBe(320)
    }
    const readme = files.get('README.txt')!.toString('utf8')
    expect(readme).toContain('Open Graph')
    expect(readme).toContain('public')
    expect(readme).toContain('#/f/tour')
  })
  it('names frames safely and writes a valid zip', () => {
    expect(frameName(3, 'a/b:c*?"<>| d')).toBe('03 a b c d.png')
    const z = unzip(zip([['a.png', Buffer.from('png')], ['b.txt', Buffer.from('hello hello hello')]]))
    expect(z.get('b.txt')!.toString()).toBe('hello hello hello')
  })
})

describe('item 42: the guide includes the walkthrough format', () => {
  it('formrec_guide carries WALKTHROUGH_FORMAT whole', () => {
    expect(GUIDE).toContain(WALKTHROUGH_FORMAT)
    expect(GUIDE).toContain('formrec_inspect_page')
    expect(GUIDE).toContain('Code anchors (optional')
  })
})

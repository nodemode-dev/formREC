/**
 * The share renditions edit makes (R3-33, R4-54), with real FFmpeg on short synthetic clips: the ladder holds only
 * heights at or below the source, every file is faststart H.264 and AAC (checked with ffprobe), share-renditions.json
 * has its shape, an unchanged recording is skipped, an edit makes them again (and the stale ones are never served),
 * a studio take is made from edit's composited export, and an imported upload gets the ladder too.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { serviceFor } from '../src/features/edit/index.js'
import { ladderFor, masterHeight, rungArgs } from '../src/features/edit/media.js'
import { readRenditions, RENDITIONS_FILE } from '../src/features/edit/renditions.js'
import { importVideo } from '../src/features/library/media.js'
import { createReadStream } from 'node:fs'
import { ff, FFMPEG } from './edit-helpers.js'
import { tempDir } from './helpers.js'

interface Stream { codec_type: string; codec_name: string; pix_fmt?: string; width?: number; height?: number }

function probeStreams(file: string): Stream[] {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' })
  return (JSON.parse(out) as { streams: Stream[] }).streams
}

/** The index (moov) comes before the media data (mdat): the file starts playing before it is fully loaded. */
async function faststart(file: string): Promise<boolean> {
  const bytes = await readFile(file)
  const moov = bytes.indexOf('moov')
  const mdat = bytes.indexOf('mdat')
  return moov > 0 && mdat > 0 && moov < mdat
}

async function sha(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function plain(library: Library, id: string, size: string, seconds = 2): Promise<string> {
  const folder = await library.prepare(id)
  ff('-f', 'lavfi', '-i', `testsrc2=s=${size}:r=15:d=${seconds}`, '-f', 'lavfi', '-i', `sine=f=440:d=${seconds}`, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(folder, 'video.mp4'))
  await library.save({ formrec: 1, id, title: id, summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', video: 'video.mp4', durationMs: seconds * 1000, chapters: [] })
  return folder
}

let library: Library
beforeAll(async () => {
  expect(FFMPEG).toBeTruthy()
  library = new Library(await tempDir('formrec-renditions-'))
})

describe('the ladder', () => {
  it('holds only heights at or below the source, and at least one', () => {
    expect(ladderFor(2160)).toEqual([360, 720, 1080, 2160])
    expect(ladderFor(1440)).toEqual([360, 720, 1080])
    expect(ladderFor(1080)).toEqual([360, 720, 1080])
    expect(ladderFor(480)).toEqual([360])
    expect(ladderFor(360)).toEqual([360])
    expect(ladderFor(180)).toEqual([360])
    expect(masterHeight(1080)).toBe(1080)
    expect(masterHeight(480)).toBe(360)
  })

  it('encodes H.264 and AAC with an even width, the index first, veryfast unless the best quality is asked for', () => {
    const args = rungArgs('in.mp4', 'out.mp4', 720, 1080)
    expect(args).toContain('veryfast')
    expect(args).toContain('+faststart')
    expect(args[args.indexOf('-vf') + 1]).toBe('scale=-2:720:flags=lanczos,setsar=1,format=yuv420p')
    expect(rungArgs('in.mp4', 'out.mp4', 720, 1080, { best: true })).toContain('slow')
    // never enlarged: a rung above the source's own height keeps the source's height
    expect(rungArgs('in.mp4', 'out.mp4', 360, 180)[rungArgs('in.mp4', 'out.mp4', 360, 180).indexOf('-vf') + 1]).toContain('scale=-2:180')
  })
})

describe('renditions of a 1080p recording', () => {
  let folder: string
  let first: Awaited<ReturnType<ReturnType<typeof serviceFor>['renditions']>>
  const progress: { stage: string; height?: number }[] = []

  beforeAll(async () => {
    folder = await plain(library, 'full-hd-2026-11-10-aaaaaa', '1920x1080')
    first = await serviceFor(library).renditions('full-hd-2026-11-10-aaaaaa', { onProgress: (p) => progress.push({ stage: p.stage, height: p.height }) })
  }, 120_000)

  it('makes 360, 720 and 1080 and nothing above the source', async () => {
    expect(first.skipped).toBe(false)
    expect(first.renditions.map((r) => r.name)).toEqual(['share-360.mp4', 'share-720.mp4', 'share-1080.mp4'])
    expect(first.renditions.map((r) => r.height)).toEqual([360, 720, 1080])
    const names = await readdir(folder)
    expect(names.filter((n) => /^share-\d+\.mp4$/.test(n)).sort()).toEqual(['share-1080.mp4', 'share-360.mp4', 'share-720.mp4'])
    expect(names.some((n) => n.startsWith('.share-'))).toBe(false)
  })

  it('writes H.264 yuv420p and AAC files that start before they are loaded', async () => {
    for (const r of first.renditions) {
      const file = path.join(folder, r.name)
      const streams = probeStreams(file)
      const v = streams.find((s) => s.codec_type === 'video')!
      const a = streams.find((s) => s.codec_type === 'audio')!
      expect(v.codec_name).toBe('h264')
      expect(v.pix_fmt).toBe('yuv420p')
      expect(a.codec_name).toBe('aac')
      expect(v.height).toBe(r.height)
      expect(v.width).toBe(r.width)
      expect(v.width! % 2).toBe(0)
      expect(Math.abs(v.width! / v.height! - 16 / 9)).toBeLessThan(0.02)
      expect(await faststart(file)).toBe(true)
    }
  })

  it('writes share-renditions.json in the contract shape, with the hash of the main export', async () => {
    const json = JSON.parse(await readFile(path.join(folder, RENDITIONS_FILE), 'utf8')) as { source: string; renditions: Record<string, unknown>[] }
    expect(json.source).toBe(await sha(path.join(folder, 'video.mp4')))
    expect(json.renditions).toHaveLength(3)
    for (const r of json.renditions) {
      expect(Object.keys(r).sort()).toEqual(['bytes', 'height', 'kbps', 'name', 'width'])
      expect((await stat(path.join(folder, r.name as string))).size).toBe(r.bytes)
      expect(r.kbps as number).toBeGreaterThan(0)
    }
    expect(await readRenditions(folder)).toBeTruthy()
    expect(progress.some((p) => p.stage === 'rung' && p.height === 720)).toBe(true)
  })

  it('does nothing the second time when the inputs are unchanged', async () => {
    const before = (await stat(path.join(folder, 'share-720.mp4'))).mtimeMs
    const again = await serviceFor(library).renditions('full-hd-2026-11-10-aaaaaa')
    expect(again.skipped).toBe(true)
    expect(again.source).toBe(first.source)
    expect((await stat(path.join(folder, 'share-720.mp4'))).mtimeMs).toBe(before)
  })

  it('makes them again after an edit, from the trimmed picture, and drops the stale files on request', async () => {
    const svc = serviceFor(library)
    const id = 'full-hd-2026-11-10-aaaaaa'
    await svc.apply(id, { op: 'trim', startMs: 0, endMs: 1000 })
    const second = await svc.renditions(id)
    expect(second.skipped).toBe(false)
    expect(second.source).not.toBe(first.source)
    const v = probeStreams(path.join(folder, 'share-720.mp4')).find((s) => s.codec_type === 'video')!
    expect(v.height).toBe(720)
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path.join(folder, 'share-720.mp4')], { encoding: 'utf8' })
    expect(Number(out)).toBeLessThan(1.6)
    expect(await readdir(folder)).not.toContain('.share-master.mp4')
    await svc.dropRenditions(id)
    expect(await readRenditions(folder)).toBeUndefined()
    expect((await readdir(folder)).filter((n) => n.startsWith('share-'))).toEqual([])
  }, 120_000)
})

describe('renditions of other sources', () => {
  it('a 480p recording gets 360p only', async () => {
    const folder = await plain(library, 'sd-2026-11-10-bbbbbb', '854x480')
    const r = await serviceFor(library).renditions('sd-2026-11-10-bbbbbb')
    expect(r.renditions.map((x) => x.height)).toEqual([360])
    expect(r.renditions[0]!.width).toBe(640)
    expect((await readdir(folder)).filter((n) => /^share-\d+\.mp4$/.test(n))).toEqual(['share-360.mp4'])
  }, 60_000)

  it('a recording shorter than 360p gets one rendition at its own height, never enlarged', async () => {
    await plain(library, 'tiny-2026-11-10-cccccc', '320x180')
    const r = await serviceFor(library).renditions('tiny-2026-11-10-cccccc')
    expect(r.renditions).toHaveLength(1)
    expect(r.renditions[0]!.name).toBe('share-360.mp4')
    expect(r.renditions[0]!.height).toBe(180)
  }, 60_000)

  it('a studio take is made from the composed export (screen, camera bubble, microphone)', async () => {
    const id = 'take-2026-11-10-dddddd'
    const folder = await library.prepare(id)
    ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=15:d=2', '-c:v', 'libvpx', '-b:v', '300k', path.join(folder, 'track-host-screen.webm'))
    ff('-f', 'lavfi', '-i', 'smptebars=s=160x120:r=15:d=2', '-c:v', 'libvpx', '-b:v', '200k', path.join(folder, 'track-host-camera.webm'))
    ff('-f', 'lavfi', '-i', 'sine=f=440:d=2', '-c:a', 'libvorbis', '-f', 'webm', path.join(folder, 'track-host-mic.webm'))
    const track = (tid: string, kind: 'screen' | 'camera' | 'mic') => ({ id: tid, kind, person: 'Host', host: true, file: `track-${tid}.webm`, offsetMs: 0, durationMs: 2000, bytes: 1, complete: true })
    await library.save({ formrec: 1, id, title: 'Take', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen', video: 'track-host-screen.webm', tracks: [track('host-screen', 'screen'), track('host-camera', 'camera'), track('host-mic', 'mic')], durationMs: 2000, chapters: [] })
    const r = await serviceFor(library).renditions(id)
    expect(r.renditions.map((x) => x.height)).toEqual([360])
    const streams = probeStreams(path.join(folder, 'share-360.mp4'))
    expect(streams.map((s) => s.codec_name).sort()).toEqual(['aac', 'h264'])
    // the hidden master is gone; only the ladder and its JSON stay
    expect((await readdir(folder)).filter((n) => n.startsWith('.share-'))).toEqual([])
  }, 120_000)

  it('an uploaded video gets the ladder too (R4-54)', async () => {
    const dir = await tempDir('formrec-upload-')
    const source = path.join(dir, 'Team sync.mp4')
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=15:d=2', '-f', 'lavfi', '-i', 'sine=f=300:d=2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source)
    const { recording } = await importVideo(library, createReadStream(source), 'Team sync.mp4', { now: new Date('2026-11-10T10:00:00Z') })
    const r = await serviceFor(library).renditions(recording.id)
    expect(r.renditions.map((x) => x.height)).toEqual([360, 720])
    const file = path.join(library.folder(recording.id), 'share-720.mp4')
    expect(probeStreams(file).find((s) => s.codec_type === 'video')!.codec_name).toBe('h264')
    expect(await faststart(file)).toBe(true)
  }, 120_000)

  it('refuses an audio-only recording and a missing one', async () => {
    const folder = await library.prepare('voice-2026-11-10-eeeeee')
    ff('-f', 'lavfi', '-i', 'sine=f=300:d=1', '-c:a', 'libvorbis', '-f', 'webm', path.join(folder, 'track-host-mic.webm'))
    await library.save({ formrec: 1, id: 'voice-2026-11-10-eeeeee', title: 'Voice', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'audio', tracks: [{ id: 'host-mic', kind: 'mic', person: 'Host', host: true, file: 'track-host-mic.webm', offsetMs: 0, durationMs: 1000, bytes: 1, complete: true }], durationMs: 1000, chapters: [] })
    await expect(serviceFor(library).renditions('voice-2026-11-10-eeeeee')).rejects.toThrow(/no picture/)
    await expect(serviceFor(library).renditions('nothing-here-2026-11-10-ffffff')).rejects.toThrow(/no recording/)
  })
})

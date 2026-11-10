/**
 * The 0.4.0 leftovers, on real servers and real files (temp data folders, port 0, real FFmpeg; skipped without it):
 * - formrec_import (documents' MCP tool) goes through the library's one importer, so an MCP import and a picker import
 *   make the same recording: the same files (WMV converted to library-import.mp4, the original kept), duration, size,
 *   poster, the library's Imported note, the saved event and the workspace's activity line;
 * - File > Open by path (POST /api/documents/open) and a formrec://open link accept .wmv and .avi and convert them as the
 *   picker upload does;
 * - one module owns the share buttons' links (integrations' links.ts outgoingLinks): the Integrations targets route,
 *   the same route asked for the link the Share dialog shows, and the formrec_share_links tool answer identically.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { Library } from '../src/store/library.js'
import { buildServer } from '../src/mcp/server.js'
import { parseDeepLink } from '../src/features/documents/deeplink.js'
import { mediaTools } from '../src/features/library/media.js'
import { LibraryStore } from '../src/features/library/store.js'
import { readActivity } from '../src/features/workspace/activity.js'
import { outgoingLinks } from '../src/features/integrations/links.js'
import { SOCIAL_BUTTONS } from '../web/src/features/share.js'
import { tempDir } from './helpers.js'

const TOKEN = 'l'.repeat(40)
let app: App
let base: string
let dataDir: string
let clips: string
let hasFfmpeg = false

function ffmpeg(out: string, extra: string[]): void {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-shortest', ...extra, out])
}

async function call(p: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, json: await res.json().catch(() => undefined) }
}

type Handler = (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>
function toolsOf(library: Library, playerBase = 'http://127.0.0.1:1/?token=x'): Record<string, { handler: Handler }> {
  return (buildServer({ library, playerBase }, 'test') as unknown as { _registeredTools: Record<string, { handler: Handler }> })._registeredTools
}
async function run(tools: Record<string, { handler: Handler }>, name: string, args: unknown): Promise<any> {
  const out = await tools[name]!.handler(args, {})
  if (out.isError) throw new Error(out.content[0]?.text)
  return JSON.parse(out.content[0]!.text)
}

beforeAll(async () => {
  dataDir = await tempDir()
  app = createApp({ dataDir, token: TOKEN, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  clips = await tempDir('formrec-leftovers-clips-')
  hasFfmpeg = (await mediaTools()).ffmpeg
  if (hasFfmpeg) {
    ffmpeg(path.join(clips, 'legacy.wmv'), ['-c:v', 'wmv2', '-c:a', 'wmav2'])
    ffmpeg(path.join(clips, 'old.avi'), ['-c:v', 'mpeg4', '-c:a', 'mp3'])
    ffmpeg(path.join(clips, 'modern.mp4'), ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'])
  }
}, 60_000)
afterAll(async () => { await app?.close() })

describe('formrec_import uses the library importer', () => {
  it('makes the same recording as the picker: conversion, original, poster, events, activity', async (t) => {
    if (!hasFfmpeg) return t.skip()
    // The picker upload (the library's route) on the app.
    const res = await fetch(`${base}/api/library/import?name=legacy.wmv`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: await readFile(path.join(clips, 'legacy.wmv')) })
    expect(res.status).toBe(200)
    const picked =((await res.json()) as { recording: { id: string; durationMs: number; video: string; viewport?: unknown; mode: string } }).recording

    // The MCP tool on its own library and data folder, as the stdio server has it (no app listeners in that process).
    const mcpDir = await tempDir('formrec-leftovers-mcp-')
    const library = new Library(mcpDir)
    const saved: string[] = []
    library.events.on('saved', (rec) => { saved.push(rec.id) })
    const tools = toolsOf(library)
    const imported = await run(tools, 'formrec_import', { path: path.join(clips, 'legacy.wmv') })
    expect(imported).toMatchObject({ kind: 'wmv', title: 'legacy', poster: true })
    const mcp = (await library.get(imported.id))!

    expect(mcp.video).toBe(picked.video)
    expect(mcp.video).toBe('library-import.mp4')
    expect(mcp.mode).toBe(picked.mode)
    expect(mcp.viewport).toEqual(picked.viewport)
    expect(Math.abs(mcp.durationMs - picked.durationMs)).toBeLessThan(100)
    const folder = library.folder(imported.id)
    expect(existsSync(path.join(folder, 'library-import.mp4'))).toBe(true)
    // The same files as the picker's recording, apart from edit's background work on the app's side.
    const keep = (names: string[]): string[] => names.filter((n) => /^(library-|recording\.json|video|captions|chapters)/.test(n)).sort()
    expect(keep(await readdir(folder))).toEqual(keep(await readdir(app.features.library.folder(picked.id))))
    expect(existsSync(path.join(folder, 'edit-thumb.png'))).toBe(true)
    expect(existsSync(path.join(folder, 'documents-video.mp4'))).toBe(false)
    expect(saved).toContain(imported.id)

    // The library's Imported note and the workspace's activity line, as for the picker's route.
    expect((await new LibraryStore(library, mcpDir).org()).placements[imported.id]?.importedFrom).toBe('legacy.wmv')
    const lines = (await readActivity(mcpDir, { action: 'imported' })).entries
    expect(lines.map((e) => e.target)).toEqual([imported.id])
    // And documents' recent list holds it, with the file it came from.
    const recent = await run(tools, 'formrec_recent', {})
    expect(recent.items[0]).toMatchObject({ id: imported.id, path: path.join(clips, 'legacy.wmv') })
    // What the picker route did on the app: the same note.
    expect((await call('/api/library')).json.org.placements[picked.id].importedFrom).toBe('legacy.wmv')
  }, 90_000)

  it('refuses a file that is not a package or a video, and imports an MP4 by path', async (t) => {
    if (!hasFfmpeg) return t.skip()
    const library = new Library(await tempDir('formrec-leftovers-mcp-'))
    const tools = toolsOf(library)
    const mp4 = await run(tools, 'formrec_import', { path: path.join(clips, 'modern.mp4') })
    expect(mp4).toMatchObject({ kind: 'mp4', title: 'modern' })
    expect((await library.get(mp4.id))!.video).toBe('library-import.mp4')
    await expect(run(tools, 'formrec_import', { path: path.join(clips, 'nothing.txt') })).rejects.toThrow(/opens .frec packages/)
  }, 60_000)
})

describe('File > Open by path takes .wmv and .avi', () => {
  it('converts both as the picker upload does, and a formrec://open link may name them', async (t) => {
    if (!hasFfmpeg) return t.skip()
    for (const [file, kind] of [['legacy.wmv', 'wmv'], ['old.avi', 'avi']] as const) {
      const opened = await call('/api/documents/open', 'POST', { path: path.join(clips, file) })
      expect(opened.status, file).toBe(201)
      expect(opened.json).toMatchObject({ kind, recording: { video: 'library-import.mp4', mode: 'screen' } })
      expect(opened.json.recording.durationMs).toBeGreaterThan(500)
      expect(existsSync(path.join(clips, file))).toBe(true)
      const picked = await fetch(`${base}/api/library/import?name=${file}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: await readFile(path.join(clips, file)) })
      const pickedRec = ((await picked.json()) as { recording: { video: string; viewport?: unknown } }).recording
      expect(pickedRec.video).toBe(opened.json.recording.video)
      expect(pickedRec.viewport).toEqual(opened.json.recording.viewport)
      expect(parseDeepLink(`formrec://open?file=${encodeURIComponent(path.join(clips, file))}`)).toMatchObject({ action: 'open' })
    }
    const refused = await call('/api/documents/open', 'POST', { path: path.join(clips, 'nothing.mkv') })
    expect(refused.status).toBe(400)
    expect(refused.json.error).toMatch(/wmv or \.avi/)
  }, 90_000)
})

describe('one owner for the share buttons\' links', () => {
  it('the targets route, the Share dialog\'s question and the MCP tool return identical links', async (t) => {
    if (!hasFfmpeg) return t.skip()
    const made = await fetch(`${base}/api/library/import?name=${encodeURIComponent('Links & more.mp4')}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: await readFile(path.join(clips, 'modern.mp4')) })
    const id = ((await made.json()) as { recording: { id: string } }).recording.id
    // The ai feature writes a summary in the background after an import, and the mail links carry it: wait for it.
    let integrations = await call(`/api/integrations/targets/${id}`)
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250))
      const again = await call(`/api/integrations/targets/${id}`)
      const settled = JSON.stringify(again.json.links) === JSON.stringify(integrations.json.links)
      integrations = again
      if (settled && i > 3) break
    }
    expect(integrations.status).toBe(200)
    const links = integrations.json.links as { id: string; label: string; href: string }[]
    // Share's buttons are exactly these, in this order; the route's separate fields are the same strings.
    expect(links.map((l) => l.id)).toEqual(SOCIAL_BUTTONS.map((b) => b.id))
    expect(links.map((l) => l.label)).toEqual(SOCIAL_BUTTONS.map((b) => b.label))
    const byId = Object.fromEntries(links.map((l) => [l.id, l.href]))
    expect(byId).toMatchObject({ linkedin: integrations.json.social.linkedin, x: integrations.json.social.x, facebook: integrations.json.social.facebook, gmail: integrations.json.gmail, email: integrations.json.mailto })
    // The Share dialog asks for the link it shows: the same link gives the same links, byte for byte.
    const same = await call(`/api/integrations/targets/${id}?link=${encodeURIComponent(integrations.json.link)}`)
    expect(same.json.links).toEqual(links)
    // A different link (with a start time) is built by the same function.
    const timed = `${integrations.json.link}?t=1m21s`
    const asked = await call(`/api/integrations/targets/${id}?link=${encodeURIComponent(timed)}`)
    expect(asked.json.links.find((l: { id: string }) => l.id === 'linkedin').href).toBe(`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(timed)}`)
    expect(asked.json.links).toEqual(outgoingLinks({ ...(await subjectFor(id)), link: timed }))
    // The MCP tool answers the same list.
    const tool = await run(toolsOf(app.features.library, `${base}/`), 'formrec_share_links', { recording: id })
    expect(tool.links).toEqual(links)
    // Only http(s) links are built around.
    for (const bad of ['javascript:alert(1)', 'https://user:pw@example.com/', 'not a link']) {
      expect((await call(`/api/integrations/targets/${id}?link=${encodeURIComponent(bad)}`)).status, bad).toBe(400)
    }
  }, 60_000)
})

async function subjectFor(id: string) {
  const { subjectOf } = await import('../src/features/integrations/subject.js')
  const rec = (await app.features.library.get(id))!
  return subjectOf(app.features.library, rec, { playerBase: `${base}/` })
}

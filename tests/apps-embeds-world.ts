/**
 * Shared setup for the apps-embeds-*.test.ts files: a temp FormRec data folder with a real recording (a short H.264
 * picture made by ffmpeg, chapters, a poster), real shares made by the share store, a PublicShareServer on port 0 (the
 * server the relay and the tunnel run), and a test-local AppContext over that folder that answers lookup and recent
 * with the share store's own functions (src/apps/context.ts is another agent's).
 */
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'
import type { Recording } from '../src/model/recording.js'
import { Library } from '../src/store/library.js'
import { Access, mayPreview } from '../src/features/share/access.js'
import { PublicShareServer } from '../src/features/share/listener.js'
import { findShare, listShares, readSettings, saveShare } from '../src/features/share/store.js'
import type { ShareInput } from '../src/features/share/model.js'
import type { AppContext, AppId, AppShareInfo } from '../src/apps/types.js'
import { tempDir } from './helpers.js'

export const WEB = path.resolve('web')
export const NOW = new Date('2026-11-10T12:00:00.000Z')

export interface World {
  dataDir: string
  library: Library
  server: PublicShareServer
  /** What the server calls its public https origin; tests may change it to see links change. */
  origin: { value: string }
  base: string
  ctx: AppContext
  config: Record<string, Record<string, string>>
  make(id: string, title: string, share?: ShareInput): Promise<string>
  close(): Promise<void>
}

export async function makeVideo(file: string): Promise<void> {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10', '-t', '9', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file])
}

function infoOf(base: string, shareId: string, rec: Recording, preview: boolean, hasPoster: boolean): AppShareInfo {
  return {
    url: `${base}/v/${shareId}`,
    shareId,
    embedUrl: `${base}/e/${shareId}`,
    preview,
    title: preview ? rec.title : 'A FormRec recording',
    summary: preview ? rec.summary : '',
    durationMs: rec.durationMs,
    width: rec.viewport?.width ?? 320,
    height: rec.viewport?.height ?? 180,
    ...(preview && hasPoster ? { posterUrl: `${base}/s-api/${shareId}/media/poster` } : {}),
    createdAt: rec.createdAt,
  }
}

export async function makeWorld(): Promise<World> {
  const dataDir = await tempDir('formrec-apps-embeds-')
  const library = new Library(dataDir)
  const access = new Access(() => NOW.getTime())
  const origin = { value: 'https://share.test' }
  const server = new PublicShareServer({ library, dataDir, webDir: WEB, access, now: () => NOW }, { origin: () => origin.value })
  const status = await server.start('127.0.0.1', 0)
  const base = `http://127.0.0.1:${status.port}`
  const config: Record<string, Record<string, string>> = {}
  const posters = new Set<string>()

  async function make(id: string, title: string, share: ShareInput = { privacy: 'link' }): Promise<string> {
    await library.prepare(id)
    const dir = library.folder(id)
    await makeVideo(path.join(dir, 'video.mp4'))
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=1', '-frames:v', '1', path.join(dir, 'share-poster.jpg')])
    posters.add(id)
    await library.save({
      formrec: 1, id, title, summary: `About ${title} <b>bold</b>`, source: 'person', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.mp4', durationMs: 9000,
      chapters: [
        { stepId: 'a', title: 'Open the <billing> page', say: 'Hello', startMs: 0, endMs: 3000, code: [] },
        { stepId: 'b', title: 'Pick a plan', say: 'Then this', startMs: 3000, endMs: 6000, code: [] },
        { stepId: 'c', title: 'Confirm', say: 'Done', startMs: 6000, endMs: 9000, code: [] },
      ],
    } as Recording)
    return (await saveShare(library, id, share, 'person', NOW)).shareId
  }

  async function lookup(link: string): Promise<AppShareInfo | undefined> {
    const m = /^\/(?:v|e)\/([A-Za-z0-9_-]{22})$/.exec(new URL(link, base).pathname)
    const found = m ? await findShare(library, m[1]!) : undefined
    if (!found) return undefined
    const rec = await library.get(found.recordingId)
    return infoOf(base, found.share.shareId, rec, mayPreview(found.share, await readSettings(dataDir), NOW), posters.has(rec.id))
  }

  const ctx: AppContext = {
    publicBase: base,
    lookup,
    async recent(limit) {
      const settings = await readSettings(dataDir)
      const out: AppShareInfo[] = []
      for (const { recordingId, share } of await listShares(library)) {
        if (!share.listed && share.privacy !== 'link') continue
        out.push(infoOf(base, share.shareId, await library.get(recordingId), mayPreview(share, settings, NOW), posters.has(recordingId)))
      }
      return out.slice(0, limit)
    },
    async config(appId: AppId) {
      return config[appId] ?? {}
    },
    async readState<T>(appId: AppId, name: string, schema: z.ZodType<T>) {
      const text = await readFile(path.join(dataDir, 'apps', appId, name), 'utf8').catch(() => undefined)
      return text === undefined ? undefined : schema.parse(JSON.parse(text))
    },
    async writeState<T>(appId: AppId, name: string, schema: z.ZodType<T>, value: T) {
      await mkdir(path.join(dataDir, 'apps', appId), { recursive: true, mode: 0o700 })
      await writeFile(path.join(dataDir, 'apps', appId, name), JSON.stringify(schema.parse(value)), { mode: 0o600 })
    },
    on() {},
    fetch,
    now: () => NOW,
    log() {},
  }

  return {
    dataDir, library, server, origin, base, ctx, config, make,
    async close() {
      await server.stop()
    },
  }
}

export interface Reply { status: number; text: string; headers: Headers; json: any }

export async function get(url: string, init: RequestInit = {}): Promise<Reply> {
  const r = await fetch(url, { redirect: 'manual', ...init })
  const text = await r.text()
  let json: unknown
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: r.status, text, headers: r.headers, json }
}

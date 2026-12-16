/**
 * Open a recording in FormCut: import every track, make a project, place each
 * track on its own timeline track at its offset. FormCut does the editing;
 * FormRec only hands over. The engine is found the way formcut's own MCP
 * server finds it: FORMCUT_ENGINE, else engine.json in formcut's data folder.
 */
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Recording } from '../model/recording.js'
import type { Library } from '../store/library.js'
import { installed, portal_root } from '../formportal_paths.js'

export const RPC_TIMEOUT_MS = 120_000

export class HandoffError extends Error {}

export function formcutDataDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform, home = os.homedir()): string {
  if (env.FORMCUT_DATA_DIR) return path.resolve(env.FORMCUT_DATA_DIR)
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'formcut')
  if (platform === 'win32') return path.join(env.LOCALAPPDATA ?? home, 'formcut')
  return path.join(env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), 'formcut')
}

/** The running engine's address; only loopback addresses are used. */
export async function findEngine(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const configured = env.FORMCUT_ENGINE?.trim()
  const raw = configured || (await readEngineRecord(formcutDataDir(env)))
  if (!raw) {
    const where = installed('formcut', portal_root(env))
    throw new HandoffError(where ? `FormCut is not running: open FormCut (installed through FormPortal at ${where}), then try again` : 'FormCut is not running and FormPortal has no FormCut install: install FormCut with FormPortal or open it, then try again')
  }
  const url = new URL(raw)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new HandoffError(`FormCut's address ${url.host} is not on this computer`)
  }
  return url.origin
}

async function readEngineRecord(dir: string): Promise<string | undefined> {
  try {
    const record = JSON.parse(await readFile(path.join(dir, 'engine.json'), 'utf8')) as { url?: unknown }
    return typeof record.url === 'string' ? record.url : undefined
  } catch {
    return undefined
  }
}

export type Rpc = (method: string, params: Record<string, unknown>) => Promise<unknown>

export function engineRpc(engine: string, fetcher: typeof fetch = fetch): Rpc {
  return async (method, params) => {
    let reply: { result?: unknown; error?: { message?: string } }
    try {
      const res = await fetcher(`${engine}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-formcut-local': '1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      })
      reply = (await res.json()) as typeof reply
    } catch (error) {
      throw new HandoffError(`FormCut did not answer ${method}: ${(error as Error).message}`)
    }
    if (reply.error) throw new HandoffError(`FormCut refused ${method}: ${reply.error.message ?? 'no reason given'}`)
    return reply.result
  }
}

/** Pictures above sound; within each, the host first. */
export function trackOrder(rec: Recording): Recording['tracks'] {
  const rank = (t: Recording['tracks'][number]): number => (t.kind === 'screen' ? 0 : t.kind === 'camera' ? 1 : 2) * 2 + (t.host ? 0 : 1)
  return [...rec.tracks].sort((a, b) => rank(a) - rank(b))
}

export async function openInFormcut(rec: Recording, library: Library, rpc: Rpc): Promise<{ projectId: string; clips: number }> {
  const sources = rec.tracks.length > 0
    ? trackOrder(rec).map((t) => ({ file: path.join(library.folder(rec.id), t.file), label: `${t.person} ${t.kind}`, startMs: Math.max(0, t.offsetMs), durationMs: t.durationMs || rec.durationMs }))
    : rec.video
      ? [{ file: path.join(library.folder(rec.id), rec.video), label: rec.title, startMs: 0, durationMs: rec.durationMs }]
      : []
  if (sources.length === 0) throw new HandoffError('this recording has nothing to edit')
  const project = (await rpc('project.create', { title: rec.title })) as { id?: string; revision?: number }
  if (!project?.id) throw new HandoffError('FormCut did not return a project')
  let revision = project.revision ?? 0
  let track = 0
  for (const source of sources) {
    const media = (await rpc('media.import', { path: source.file })) as { id?: string; kind?: string }
    if (!media?.id) throw new HandoffError(`FormCut did not import ${source.label}`)
    const clip = {
      id: randomBytes(8).toString('hex'),
      kind: media.kind ?? 'video',
      label: source.label,
      mediaId: media.id,
      start: source.startMs / 1000,
      duration: Math.max(0.1, source.durationMs / 1000),
      sourceIn: 0,
    }
    const edited = (await rpc('project.edit', { id: project.id, revision, commands: [{ op: 'clip.add', track, clip }] })) as { revision?: number }
    revision = edited?.revision ?? revision + 1
    track += 1
  }
  return { projectId: project.id, clips: sources.length }
}

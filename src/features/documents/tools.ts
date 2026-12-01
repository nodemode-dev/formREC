/** The documents feature's MCP tools: packages in and out, open a recording in the app, the recent list, exports. */
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { FeatureMcpDeps } from '../types.js'
import { recordingLink } from './deeplink.js'
import { exportPackage } from './package.js'
import {
  agentRoots, checkExportPath, checkOpenPath, ExportSchema, recentList, startExport, touchRecent,
} from './service.js'
import { GuideRequestSchema, runGuide } from './guide-run.js'
import { makePoster } from './media.js'
import { noteOpened, openAny } from './open.js'

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }

async function reply(work: () => Promise<unknown>): Promise<Result> {
  try {
    const value = await work()
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/).describe('recording id from formrec_list')

export function registerTools(server: McpServer, deps: FeatureMcpDeps, roots: () => string[] = agentRoots): void {
  const link = async (recId: string): Promise<{ player?: string; deepLink: string }> => {
    const base = await deps.playerBase()
    return { ...(base ? { player: `${base}#/f/${recId}` } : {}), deepLink: recordingLink(recId) }
  }
  server.registerTool(
    'formrec_package_export',
    {
      title: 'Export a recording as a FormREC package',
      description:
        'Write one recording (recording.json, its video or tracks, captions, chapters and every feature sidecar) to a single .frec file, to hand to a person or another computer. `path` is an absolute path ending in .frec under the home or temporary folder; an existing file is never replaced.',
      inputSchema: { id, path: z.string().describe('absolute path of the new .frec file, for example ~/Desktop/tour.frec expanded') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) => reply(async () => {
      const out = await checkExportPath(expand(input.path), roots())
      const done = await exportPackage(deps.library, input.id, out)
      return { file: done.file, bytes: done.bytes, files: done.manifest.files }
    }),
  )
  server.registerTool(
    'formrec_import',
    {
      title: 'Import a FormREC package or a video',
      description:
        'Add a .frec package, or a video (MP4, MOV, M4V, WebM, WMV or AVI; WMV and AVI are converted to MP4), to the library as a NEW recording (a new id; nothing saved is replaced). Videos go through the library importer, the same one the app uses for File > Open, so the recording, poster, events and activity are the same. Sizes are capped and unsafe packages are refused. `path` is absolute, under the home or temporary folder. Returns the recording, its player link and its formrec:// link.',
      inputSchema: { path: z.string().describe('absolute path of a .frec, .webm, .mp4, .m4v, .mov, .wmv or .avi file') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) => reply(async () => {
      const real = await checkOpenPath(expand(input.path), deps.dataDir, roots())
      const host = { library: deps.library, dataDir: deps.dataDir }
      const done = await openAny(host, real, path.basename(real), false)
      await noteOpened(host, done.recording.id, path.basename(real), real)
      // The app makes the poster when it sees the save; this process has no such listener, so it is made here too.
      const poster = await makePoster(deps.library, done.recording)
      return { id: done.recording.id, title: done.recording.title, kind: done.kind, importedFrom: done.importedFrom, poster, ...(await link(done.recording.id)) }
    }),
  )
  server.registerTool(
    'formrec_open',
    {
      title: 'Open a recording in FormREC',
      description:
        'Mark a recording as opened (it goes to the top of Open Recent) and return the link that shows it: the player URL on the running FormREC (with its token) and the formrec://f/<id> deep link the desktop app answers. Give the person the player link.',
      inputSchema: { id },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) => reply(async () => {
      const rec = await deps.library.get(input.id)
      if (!rec) throw new Error(`no recording ${input.id}`)
      await touchRecent(deps.dataDir, rec.id, new Date())
      return { id: rec.id, title: rec.title, ...(await link(rec.id)) }
    }),
  )
  server.registerTool(
    'formrec_recent',
    {
      title: 'Recently opened recordings',
      description: 'The recordings opened most recently in FormREC (File > Open Recent), newest first, with whether each still exists and the file it was opened from.',
      inputSchema: { limit: z.number().int().min(1).max(20).optional().describe('how many, at most 20') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) => reply(async () => ({ items: await recentList(deps.library, input.limit ?? 20) })),
  )
  server.registerTool(
    'formrec_picture_guide',
    {
      title: 'Make a picture guide from a recording',
      description:
        "Turn a recording with steps (a walkthrough) into a picture guide: numbered steps, each with its picture (the interactive demo's step picture with the hotspot drawn in), title and words. Hidden demo steps are left out. Builds the demo first when there is none (needs FFmpeg). format: html (one self-contained page), markdown (a zip with guide.md and images/), pdf (printed by the recorder's Chromium), formmd (a page in form.md with the pictures uploaded; publishing again replaces the page) or confluence (a new page with the pictures attached). Files are written under the data folder's documents/guides/<id>/ and their path is returned; pages return their link. formmd and confluence need the connection set up in Settings, Integrations.",
      inputSchema: {
        id,
        format: z.enum(['html', 'markdown', 'pdf', 'formmd', 'confluence']).optional().describe('default html'),
        rebuild: z.boolean().optional().describe('take the step pictures again from the recording (edits to words and hotspots are kept)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (input) => reply(() => runGuide(deps.library, input.id, GuideRequestSchema.parse({ format: input.format, rebuild: input.rebuild }))),
  )
  server.registerTool(
    'formrec_export',
    {
      title: 'Export a playable video or audio file',
      description:
        "Render a recording to MP4 (H.264 and AAC), WebM, M4A or WAV with FFmpeg, waiting until it is written. A studio take's screen, camera and microphones are composed at their offsets: layout bubble (camera in a corner), screen, camera or side. Captions: none, sidecar (an .srt beside it) or burn. Needs FFmpeg on this computer. Returns the file's path in the recording's folder.",
      inputSchema: {
        id,
        format: z.enum(['mp4', 'webm', 'm4a', 'wav']).optional(),
        layout: z.enum(['bubble', 'screen', 'camera', 'side']).optional(),
        captions: z.enum(['none', 'sidecar', 'burn']).optional(),
        noiseFilter: z.boolean().optional().describe('clean the microphone sound with the noise filter; the file is named ...-clean'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) => reply(async () => {
      const options = ExportSchema.parse({ format: input.format, layout: input.layout, captions: input.captions, noiseFilter: input.noiseFilter })
      const started = await startExport(deps.library, input.id, options)
      const done = await started.done
      if (done.state !== 'done' || !done.file) throw new Error(done.error ?? 'the export failed')
      const folder = deps.library.folder(input.id)
      return { file: path.join(folder, done.file), ...(done.captionsFile ? { captions: path.join(folder, done.captionsFile) } : {}) }
    }),
  )
}

function expand(file: string): string {
  return file === '~' || file.startsWith('~/') ? path.join(os.homedir(), file.slice(1)) : file
}

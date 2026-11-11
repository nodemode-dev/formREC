/**
 * The interactive feature's MCP tools: formrec_interactive_demo (build or read a recording's demo, with the links
 * where it opens) and formrec_interactive_export (the offline zip). Handlers are plain functions, testable without a
 * transport; the replies hold step words and links, never file contents.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { defaultWebDir } from '../../server/http.js'
import { UPDATES, reply } from '../../mcp/reply.js'
import type { FeatureMcpDeps } from '../types.js'
import { runtimeFor } from '../share/index.js'
import { readEvents } from '../share/store.js'
import { LANGUAGE } from '../transcripts/schema.js'
import { buildDemo } from './build.js'
import { exportDemo } from './export.js'
import { demoInsights } from './insights.js'
import { InteractiveError } from './model.js'
import { buildability, demoLinks } from './routes.js'
import { readDemo } from './store.js'
import { translateDemo, translationState } from './translate.js'

export interface InteractiveToolDeps {
  deps: FeatureMcpDeps
  webDir?: string
}

async function recordingOf(t: InteractiveToolDeps, id: string) {
  const rec = await t.deps.library.get(id)
  if (!rec) throw new InteractiveError(404, `no recording ${id}`)
  return rec
}

export async function demoTool(t: InteractiveToolDeps, input: { id: string; build?: boolean; translate?: string }) {
  const rec = await recordingOf(t, input.id)
  const rt = runtimeFor({ library: t.deps.library, dataDir: t.deps.dataDir, webDir: t.webDir ?? defaultWebDir(), now: () => new Date() })
  let demo = await readDemo(t.deps.library, rec.id).catch(() => undefined)
  if (input.build ?? !demo) {
    const can = await buildability(rec, t.deps.library)
    if (!can.ok) throw new InteractiveError(409, can.reason ?? 'a demo cannot be made from this recording')
    demo = await buildDemo(t.deps.library, rec)
  }
  if (input.translate && demo) demo = await translateDemo(t.deps.library, t.deps.dataDir, rec.id, input.translate)
  if (!demo) return { id: rec.id, built: false, note: 'No demo yet; call again with build true.' }
  const { links, embed } = await demoLinks(rt, t.deps.library, rec.id)
  return {
    id: rec.id,
    built: true,
    title: demo.title,
    builtAt: demo.builtAt,
    picture: demo.picture,
    steps: demo.steps.map((s) => ({ id: s.id, title: s.title, text: s.text, hidden: s.hidden, hotspot: s.hotspot ?? null })),
    endCard: demo.end ? { title: demo.end.title, cta: demo.end.cta ?? null } : null,
    translation: await translationState(t.deps.library, rec.id, demo),
    insights: demoInsights(demo, await readEvents(t.deps.library, rec.id)),
    links,
    embed,
    ...(links.length === 0 ? { note: 'Not shared yet, so there is no link. Share the recording (formrec_share) or export the demo (formrec_interactive_export).' } : {}),
  }
}

export async function exportTool(t: InteractiveToolDeps, input: { id: string }) {
  const rec = await recordingOf(t, input.id)
  const made = await exportDemo(t.deps.library, t.deps.dataDir, t.webDir ?? defaultWebDir(), rec.id)
  return { id: rec.id, zip: made.zip, bytes: made.bytes, files: made.files, note: 'Unzip anywhere and open demo.html; it works offline.' }
}

export function registerInteractiveTools(server: McpServer, deps: FeatureMcpDeps): void {
  const t: InteractiveToolDeps = { deps }
  const id = z.string().describe('recording id from formrec_list')
  server.registerTool('formrec_interactive_demo', {
    title: 'Build or read an interactive demo',
    description: 'Make a click-through demo from a recording that has steps (a walkthrough): one picture per step, a hotspot over the element the step pointed at, the step\'s words as the callout, Back and Next, and an end card with the recording\'s call to action when it has one. Builds it when there is none (or when build is true; the owner\'s edits are kept), otherwise reads it. A person\'s recording with chapters gets its recorded clicks as hotspots, and one with only clicks gets a step per click. Returns the steps (id, title, text, hidden, hotspot in the picture\'s pixels), the viewers\' insights (views, where they stop, hotspot against Next, call to action, completion; shown steps only), the languages it can be translated into and the demo links on the share servers (/i/[shareId], and ?embed=1 for an embed), which exist once the recording is shared. Needs FFmpeg.',
    inputSchema: {
      id,
      build: z.boolean().optional().describe('true: make the pictures again; false: only read; left out: build only when there is no demo yet'),
      translate: z.string().regex(LANGUAGE).optional().describe('a language code the recording\'s transcript already has a translation for (see translation.languages): make the demo\'s words in it; needs an AI provider'),
    },
    annotations: UPDATES,
  }, (input) => reply(() => demoTool(t, input)))
  server.registerTool('formrec_interactive_export', {
    title: 'Export an interactive demo as a zip',
    description: 'Write the recording\'s demo as a zip with demo.html and its pictures. The page works offline, from a file or any static host. Hidden steps are left out. Build the demo first with formrec_interactive_demo.',
    inputSchema: { id },
    annotations: UPDATES,
  }, (input) => reply(() => exportTool(t, input)))
}

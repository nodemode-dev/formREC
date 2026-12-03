/**
 * The demos that ship with FormRec, as an agent sees them: what each shows and where a person opens it.
 * The ids match src/server/http.ts DEMO_IDS and web/src/demos.ts (tests/mcp.test.ts holds them together).
 * Each demo's recording.json is read from a fixed list of ids and one fixed file name, never a name the caller chose.
 */
import path from 'node:path'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolvePlayerBase, type PlayerBase } from './tools.js'

export interface DemoEntry {
  id: string
  title: string
  kind: 'walkthrough' | 'studio'
  shows: string
  pointAt: string
}

export const DEMOS: readonly DemoEntry[] = [
  {
    id: 'formvis-walkthrough',
    title: 'A FormVis walkthrough, narrated',
    kind: 'studio',
    shows:
      "A screen take of FormVis, the Form family's image editor, from its video on formai.tools: the screen track, a narrator's camera as the bubble, the narration and the video's own soundtrack each on a microphone track, captions, a chapter per tool (Generative Fill, Relight, Remove background, an agent finishing the picture over MCP) and a few viewer comments at their moments.",
    pointAt: 'someone who wants to record a narrated product walkthrough of an app, or to see a screen take with a presenter, chapters and comments',
  },
  {
    id: 'formportal-walkthrough',
    title: 'A FormPortal walkthrough, narrated',
    kind: 'studio',
    shows:
      "A screen take of FormPortal, the installer for the Form apps, from its video on formai.tools: the screen track, a narrator's camera as the bubble, the narration and the soundtrack on their own tracks, captions, a chapter per section (install every app, update then go back, files with history, built for agents) and viewer comments.",
    pointAt: 'someone recording an install or onboarding walkthrough, or who wants to see a narrated screen take with chapters',
  },
  {
    id: 'self-tour',
    title: 'A tour of FormREC',
    kind: 'walkthrough',
    shows:
      'A walkthrough an agent made with no person: FormREC played examples/formrec-self-tour.json headless with a cursor, a highlight ring and captions. Home, the library, the studio, guests and the player, each chapter linked to the route it shows and the code that draws it.',
    pointAt: 'someone who wants to see what an agent-made walkthrough looks like, or how chapters carry code anchors',
  },
  {
    id: 'studio-guest',
    title: 'A studio take with a guest',
    kind: 'studio',
    shows:
      'A camera take with a host and one guest on the same network: the guest paired with a six-digit code over HTTPS and recorded their own camera and microphone. Every camera and microphone is its own track at its offset, the guest camera a tile beside the host picture, marks as chapters.',
    pointAt: 'someone who wants to record a podcast or interview, or to see what guests and a track per source give them',
  },
  {
    id: 'podcast-episode',
    title: 'A podcast episode with two speakers',
    kind: 'studio',
    shows:
      'A short episode of an invented show, Small Tracks: a host and a guest, each with a camera and a microphone on its own track, captions naming who speaks, and a chapter for each part of the episode (welcome, why a track per voice, levels, goodbye).',
    pointAt: 'someone planning a podcast or a two-person interview who wants to see the finished shape: tracks to edit apart and chapters to jump between',
  },
]

/** The player route of a demo, relative to the page FormRec serves. */
export const demoRoute = (id: string): string => `#/demo/${id}`

/** dist/web/demos when running the build, demos/ in a checkout. */
export function defaultDemosDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url))
  for (const candidate of ['../../web/demos', '../../demos']) {
    const dir = path.resolve(here, candidate)
    if (existsSync(dir)) return dir
  }
  return undefined
}

interface DemoRecording {
  durationMs?: number
  chapters?: { stepId?: string; title?: string; startMs?: number }[]
  tracks?: { id?: string; kind?: string }[]
}

async function readDemo(dir: string | undefined, id: string): Promise<DemoRecording | undefined> {
  if (!dir) return undefined
  try {
    return JSON.parse(await readFile(path.join(dir, id, 'recording.json'), 'utf8')) as DemoRecording
  } catch {
    return undefined
  }
}

export async function demosTool(deps: { playerBase?: PlayerBase; demosDir?: string }) {
  const dir = deps.demosDir ?? defaultDemosDir()
  const base = await resolvePlayerBase(deps.playerBase)
  const demos = await Promise.all(
    DEMOS.map(async (d) => {
      const rec = await readDemo(dir, d.id)
      return {
        ...d,
        route: demoRoute(d.id),
        player: base ? `${base}${demoRoute(d.id)}` : undefined,
        durationMs: rec?.durationMs,
        tracks: rec?.tracks?.length,
        chapters: rec?.chapters?.map((c) => ({ id: c.stepId, title: c.title, startMs: c.startMs })),
      }
    }),
  )
  return {
    note: 'The player links open while FormREC is running (formrec serve, or the desktop app); in FormREC they are also on Home under Demos and in Help > Demo. A demo opens under a Demo bar and is never added to the library.',
    demos,
  }
}

/** The demos section of formrec_guide. */
export function demosGuide(): string {
  const lines = DEMOS.map((d) => `- ${d.id}: ${d.title} (${d.kind}). ${d.shows} Point at it for ${d.pointAt}.`)
  return `Demos that ship with FormREC (formrec_demos lists them with chapters and the player link,
<player>#/demo/<id> on the running server):
${lines.join('\n')}`
}

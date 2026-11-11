/**
 * The local provider: every output made from the recording's own material, with no model and no network, so it always
 * works. Titles from the first sentence or the chapters, summaries from chapter titles, chapters from marks or the
 * pauses between what was said (and scene changes when ffmpeg found them), tasks from imperative sentences, calls to
 * action from URLs, documents and messages from fixed templates filled with the steps.
 */
import type { Item, Kind, Target, Tone } from './schema.js'
import { clock, type Material, type Segment } from './material.js'
import { consoleErrorLines, environmentLine, failedRequestLines, issueSections } from './bugreport.js'
import { codeLines } from './bugcode.js'

export interface Made { text: string; items?: Item[] }

export interface MakeOptions { tone?: Tone; target?: Target; scenes?: number[] }

const MIN_WORDS = 3

export function sentences(segments: readonly Segment[]): { text: string; atMs: number }[] {
  const out: { text: string; atMs: number }[] = []
  for (const s of segments) {
    for (const part of s.text.split(/(?<=[.!?])\s+/)) {
      const text = part.trim()
      if (text.split(/\s+/).length >= MIN_WORDS) out.push({ text, atMs: s.startMs })
    }
  }
  return out
}

function cap(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  if (one.length <= max) return one
  const cut = one.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[,;:.]+$/, '')}...`
}

/** A step: a chapter, or a stretch of the transcript between long pauses. */
export interface Step { atMs: number; endMs: number; title: string; say: string; page?: string; code: string[]; frame?: string }

const PAUSE_MS = 2500
const WINDOW_MS = 60_000

export function steps(m: Material, scenes: readonly number[] = []): Step[] {
  const frameAt = (ms: number): string | undefined => {
    const near = m.frames.filter((f) => Math.abs(f.atMs - ms) < 1500).sort((a, b) => Math.abs(a.atMs - ms) - Math.abs(b.atMs - ms))
    return near[0]?.file
  }
  if (m.rec.chapters.length > 0) {
    return m.rec.chapters.map((c) => ({
      atMs: c.startMs, endMs: c.endMs, title: c.title, say: c.say, page: c.pageUrl,
      code: c.code.map((a) => `${a.path}${a.line ? `:${a.line}` : ''}`), frame: frameAt(c.startMs),
    }))
  }
  const segs = m.segments
  if (segs.length === 0) {
    return scenes.map((atMs, i) => ({ atMs, endMs: scenes[i + 1] ?? m.rec.durationMs, title: `Scene ${i + 1}`, say: '', code: [], frame: frameAt(atMs) }))
  }
  const groups: Segment[][] = []
  let current: Segment[] = []
  for (const s of segs) {
    const last = current.at(-1)
    const start = current[0]
    const scene = last && scenes.some((t) => t > last.startMs && t <= s.startMs)
    if (last && start && (s.startMs - last.endMs > PAUSE_MS || s.startMs - start.startMs > WINDOW_MS || scene)) {
      groups.push(current)
      current = []
    }
    current.push(s)
  }
  if (current.length > 0) groups.push(current)
  return groups.map((g, i) => {
    const say = g.map((s) => s.text).join(' ')
    const first = sentences(g)[0]?.text ?? say
    const atMs = g[0]!.startMs
    return { atMs, endMs: groups[i + 1]?.[0]?.startMs ?? m.rec.durationMs, title: cap(first.replace(/[.!?]+$/, ''), 60), say, code: [], frame: frameAt(atMs) }
  })
}

const IMPERATIVE = /^(please\s+)?(add|fix|check|update|remove|delete|make|send|review|create|open|run|test|deploy|call|email|schedule|ask|write|move|change|set|install|merge|ship|file|book|share|follow up|reach out|confirm|prepare|draft|finish|look into|investigate)\b/i
const CUE = /\b(we need to|we should|you should|i need to|let's|don't forget to|make sure|action item|todo|to do:|can you|could you|next step)\b/i

export function findTasks(m: Material): Item[] {
  const out: Item[] = []
  const seen = new Set<string>()
  for (const s of sentences(m.segments)) {
    if (!IMPERATIVE.test(s.text) && !CUE.test(s.text)) continue
    const text = cap(s.text.replace(/^(so|and|ok|okay|now),?\s+/i, ''), 160)
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ atMs: s.atMs, text, done: false })
  }
  return out.slice(0, 30)
}

const FILLER = /\b(um+|uh+|erm|you know|like,|i mean|sort of|kind of)\b/gi

export function findCuts(m: Material): Item[] {
  const out: Item[] = []
  const segs = m.segments
  const first = segs[0]
  if (first && first.startMs > 3000) out.push({ atMs: 0, endMs: first.startMs, text: 'Silence before anyone speaks', kind: 'silence' })
  for (let i = 1; i < segs.length; i++) {
    const gap = segs[i]!.startMs - segs[i - 1]!.endMs
    if (gap > 3000) out.push({ atMs: segs[i - 1]!.endMs, endMs: segs[i]!.startMs, text: `A pause of ${Math.round(gap / 1000)} s`, kind: 'silence' })
  }
  for (const s of segs) {
    const fillers = s.text.match(FILLER)?.length ?? 0
    const words = s.text.split(/\s+/).length
    if (fillers >= 2 && fillers / words > 0.12) out.push({ atMs: s.startMs, endMs: s.endMs, text: `Filler words (${fillers}) in "${cap(s.text, 60)}"`, kind: 'filler' })
  }
  const said = new Map<string, number>()
  for (const s of sentences(segs)) {
    const key = s.text.toLowerCase().replace(/[^a-z0-9 ]/g, '')
    if (said.has(key)) out.push({ atMs: s.atMs, text: `Said again: "${cap(s.text, 60)}"`, kind: 'repeat' })
    else said.set(key, s.atMs)
  }
  return out.sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0))
}

function linkLabel(url: string): string {
  try {
    const u = new URL(url)
    const tail = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')
    return cap(`${u.hostname.replace(/^www\./, '')}${tail}`, 48)
  } catch {
    return url
  }
}

function at(m: Material, ms: number): string {
  return m.player ? `${clock(ms)} in ${m.player}` : clock(ms)
}

function title(m: Material, list: Step[]): string {
  const first = sentences(m.segments)[0]?.text
  const named = m.rec.chapters.filter((c) => !/^(mark|chapter|step)\s*\d*$/i.test(c.title.trim()))
  if (named.length >= 2) return cap(`${named[0]!.title}: ${named.slice(1, 3).map((c) => c.title).join(', ')}`, 70)
  if (first) return cap(first.replace(/[.!?]+$/, ''), 70)
  if (list[0]) return cap(list[0].title, 70)
  return m.rec.title
}

function summary(m: Material, list: Step[]): string {
  if (list.length === 0) return `A ${clock(m.rec.durationMs)} ${m.rec.mode} recording with nothing said and no chapters yet.`
  const topics = list.slice(0, 6).map((s) => s.title)
  const lead = sentences(m.segments)[0]?.text
  const parts = [`This ${clock(m.rec.durationMs)} recording covers ${topics.length === 1 ? topics[0] : `${topics.slice(0, -1).join(', ')} and ${topics.at(-1)}`}.`]
  if (lead && !topics.some((t) => lead.startsWith(t))) parts.push(cap(lead, 220))
  const tasks = findTasks(m)
  if (tasks.length > 0) parts.push(`${tasks.length} ${tasks.length === 1 ? 'action item was' : 'action items were'} mentioned.`)
  return parts.join(' ')
}

function stepLines(m: Material, list: Step[], pictures: boolean): string[] {
  const out: string[] = []
  list.forEach((s, i) => {
    out.push(`${i + 1}. **${s.title}** (${clock(s.atMs)})`)
    if (s.say && s.say !== s.title) out.push(`   ${cap(s.say, 400)}`)
    if (s.page) out.push(`   Page: ${s.page}`)
    for (const c of s.code) out.push(`   Code: \`${c}\``)
    if (pictures && s.frame) out.push(`   ![Step ${i + 1}](${s.frame})`)
  })
  void m
  return out
}

function greeting(tone: Tone | undefined): string {
  if (tone === 'formal') return 'Hello,'
  if (tone === 'friendly') return 'Hi all!'
  if (tone === 'brief') return ''
  return 'Hi,'
}

const NONE: Partial<Record<Kind, string>> = {
  tasks: 'No action items found in what was said.',
  ctas: 'No links found in this recording.',
  cuts: 'No cuts suggested: no long pauses, filler words or repeats found.',
  chapters: 'No chapters found: nothing was marked or said.',
}

/** An output from templates; a list that comes out empty says so in words, so no output is ever blank. */
export function makeLocal(kind: Kind, m: Material, opts: MakeOptions = {}): Made {
  const made = makeRaw(kind, m, opts)
  return made.text.trim() === '' ? { ...made, text: NONE[kind] ?? 'Nothing to say yet.' } : made
}

function makeRaw(kind: Kind, m: Material, opts: MakeOptions): Made {
  const list = steps(m, opts.scenes)
  const name = m.rec.title
  const link = m.player ?? `formrec recording ${m.rec.id}`
  const tasks = findTasks(m)
  const brief = opts.tone === 'brief'
  switch (kind) {
    case 'title':
      return { text: title(m, list) }
    case 'summary':
      return { text: summary(m, list) }
    case 'chapters': {
      const items = list.map((s) => ({ atMs: s.atMs, text: s.title }))
      return { text: items.map((i) => `${clock(i.atMs)} ${i.text}`).join('\n'), items }
    }
    case 'tasks':
      return { text: tasks.map((t) => `${clock(t.atMs ?? 0)} ${t.text}`).join('\n'), items: tasks }
    case 'ctas': {
      const items = m.links.map((l) => ({ atMs: l.atMs, text: `Open ${linkLabel(l.url)}`, url: l.url }))
      return { text: items.map((i) => `${clock(i.atMs)} ${i.text} ${i.url}`).join('\n'), items }
    }
    case 'cuts': {
      const items = findCuts(m)
      return { text: items.map((i) => `${clock(i.atMs ?? 0)}-${clock(i.endMs ?? i.atMs ?? 0)} ${i.text}`).join('\n'), items }
    }
    case 'overlays': {
      const items: Item[] = [{ atMs: 0, endMs: 3000, text: title(m, list), kind: 'intro' }]
      for (const s of list.slice(0, 12)) items.push({ atMs: s.atMs, endMs: Math.min(s.endMs, s.atMs + 3000), text: s.title, kind: 'point' })
      items.push({ atMs: Math.max(0, m.rec.durationMs - 3000), endMs: m.rec.durationMs, text: m.links[0] ? `Next: ${linkLabel(m.links[0].url)}` : 'Thanks for watching', kind: 'outro' })
      return { text: items.map((i) => `${clock(i.atMs ?? 0)} [${i.kind}] ${i.text}`).join('\n'), items }
    }
    case 'speaker-notes':
      return { text: list.map((s) => `- ${clock(s.atMs)} ${s.title}${s.say && s.say !== s.title ? `: ${cap(s.say, 140)}` : ''}`).join('\n') || '- Say what this recording is for.\n- Show the first step.\n- Say what to do next.' }
    case 'notes': {
      const people = [...new Set((m.rec.tracks ?? []).map((t) => t.person))]
      return {
        text: [
          `# ${name}: notes`, '',
          `Date: ${m.rec.createdAt.slice(0, 10)}`, `Length: ${clock(m.rec.durationMs)}`,
          people.length > 0 ? `Attendees: ${people.join(', ')}` : 'Attendees: not recorded', '',
          '## Recap', summary(m, list), '',
          '## Highlights', ...(list.length > 0 ? list.map((s) => `- ${clock(s.atMs)} ${s.title}`) : ['- None marked']), '',
          '## Action items', ...(tasks.length > 0 ? tasks.map((t) => `- [ ] ${t.text} (${clock(t.atMs ?? 0)})`) : ['- None found']), '',
          `Recording: ${link}`,
        ].join('\n'),
      }
    }
    case 'jira-updates':
      return {
        text: tasks.length === 0 ? 'No work updates found: nothing in this recording reads as an action item.'
          : ['Suggested Jira updates from this recording (review before applying):', ...tasks.map((t) => `- Create or update an item: ${t.text} (said at ${clock(t.atMs ?? 0)}, ${at(m, t.atMs ?? 0)})`)].join('\n'),
      }
    case 'agent-prompt':
      return { text: agentPrompt(m, list, opts.target ?? 'claude') }
    case 'doc-sop':
      return { text: [`# SOP: ${name}`, '', '## Purpose', summary(m, list), '', '## Scope', `Who follows this procedure and when. Recorded ${m.rec.createdAt.slice(0, 10)}.`, '', '## Procedure', ...stepLines(m, list, true), '', '## Notes', ...(tasks.length > 0 ? tasks.map((t) => `- ${t.text}`) : ['- None']), '', `Video: ${link}`].join('\n') }
    case 'doc-guide':
      return { text: [`# How to: ${name}`, '', summary(m, list), '', '## Steps', ...stepLines(m, list, true), '', `Watch the recording: ${link}`].join('\n') }
    case 'doc-pr': {
      const code = [...new Set(list.flatMap((s) => s.code))]
      return { text: ['## Summary', summary(m, list), '', '## Changes', ...(code.length > 0 ? code.map((c) => `- \`${c}\``) : list.map((s) => `- ${s.title}`)), '', '## How to test', ...list.map((s, i) => `${i + 1}. ${s.title}`), '', `Walkthrough video: ${link}`].join('\n') }
    }
    case 'doc-qa':
      return { text: [`# QA steps: ${name}`, '', ...list.flatMap((s, i) => [`${i + 1}. ${s.title}`, `   Expected: ${s.say ? cap(s.say, 200) : 'the step completes without errors'}`]), '', `Reference video: ${link}`].join('\n') }
    case 'doc-code': {
      const blocks = list.filter((s) => s.code.length > 0)
      return { text: [`# Code notes: ${name}`, '', ...(blocks.length > 0 ? blocks.flatMap((s) => [`## ${s.title}`, ...s.code.map((c) => `- \`${c}\``), s.say ? cap(s.say, 400) : '', '']) : ['No code anchors in this recording; the steps are:', ...stepLines(m, list, false)]), '', `Video: ${link}`].join('\n') }
    }
    case 'doc-confluence':
      return { text: [`# ${name}`, '', '## Key points', ...list.slice(0, 8).map((s) => `- ${s.title}`), '', '## Step by step', ...stepLines(m, list, true), '', '## Video', link].join('\n') }
    case 'issue-jira':
    case 'issue-linear':
    case 'issue-github': {
      const failed = m.rec.chapters.find((c) => c.error)
      // With a bug report from the extension, the first console error says what happened and when.
      const firstError = m.bug?.console.find((c) => c.level === 'error')
      const actual = failed?.error ?? (firstError ? `${firstError.text} (at ${clock(firstError.atMs)} in the video)` : 'Describe what happened instead (see the video).')
      const videoAt = failed ? failed.startMs : firstError?.atMs
      return {
        text: [
          `${kind === 'issue-github' ? '## ' : ''}${failed ? `Bug: ${failed.title} fails` : `Bug: ${title(m, list)}`}`, '',
          '**Description**', failed?.error ?? summary(m, list), '',
          '**Steps to reproduce**', ...list.map((s, i) => `${i + 1}. ${s.title}${s.page ? ` (${s.page})` : ''}`), '',
          '**Expected**', 'Describe what should happen.', '',
          '**Actual**', actual, '',
          ...issueSections(m.bug, (t) => `**${t}**`, m.bugCode),
          `**Video**: ${link}${videoAt !== undefined ? ` at ${clock(videoAt)}` : ''}`,
        ].join('\n'),
      }
    }
    case 'msg-slack':
      return { text: [greeting(opts.tone), `*${name}* (${clock(m.rec.durationMs)})`, brief ? '' : summary(m, list), ...(brief ? [] : list.slice(0, 5).map((s) => `• ${clock(s.atMs)} ${s.title}`)), link].filter(Boolean).join('\n') }
    case 'msg-teams':
      return { text: [greeting(opts.tone), `**${name}** (${clock(m.rec.durationMs)})`, brief ? '' : summary(m, list), ...(brief ? [] : list.slice(0, 5).map((s) => `- ${clock(s.atMs)} ${s.title}`)), `[Watch the recording](${link})`].filter(Boolean).join('\n\n') }
    case 'msg-email':
      return { text: [`Subject: ${name}`, '', greeting(opts.tone), '', summary(m, list), '', ...(brief ? [] : ['What it covers:', ...list.slice(0, 6).map((s) => `- ${clock(s.atMs)} ${s.title}`), '']), ...(tasks.length > 0 && !brief ? ['Action items:', ...tasks.slice(0, 5).map((t) => `- ${t.text}`), ''] : []), `Watch it here: ${link}`, '', opts.tone === 'formal' ? 'Kind regards,' : 'Thanks,'].join('\n') }
    case 'msg-jira':
      return { text: [`Recorded a walkthrough: ${name} (${clock(m.rec.durationMs)}).`, summary(m, list), ...list.slice(0, 5).map((s) => `* ${clock(s.atMs)} ${s.title}`), `Video: ${link}`].join('\n') }
  }
}

export const TARGET_NAMES: Record<Target, string> = { claude: 'Claude Code', cursor: 'Cursor', codex: 'Codex' }

/** Record for agent: the recording as a step-by-step prompt, with timestamps, pages, code and the frame of each step. */
export function agentPrompt(m: Material, list: Step[], target: Target): string {
  const tasks = findTasks(m)
  const lines = [
    `# Task for ${TARGET_NAMES[target]}: ${m.rec.title}`, '',
    'A person recorded what they want done, narrating while they showed it. Follow the action plan below. Each step says',
    'when it happens in the recording, what was said, the page and the code it is about, and a picture of the screen.', '',
    '## Goal', summary(m, list), '', '## Action plan',
  ]
  list.forEach((s, i) => {
    lines.push(`${i + 1}. [${clock(s.atMs)}] ${s.title}`)
    if (s.say && s.say !== s.title) lines.push(`   Said: "${cap(s.say, 600)}"`)
    if (s.page) lines.push(`   Page: ${s.page}`)
    for (const c of s.code) lines.push(`   Code: ${c}`)
    if (s.frame) lines.push(`   Frame: ${s.frame}`)
  })
  if (list.length === 0) lines.push('1. Nothing was marked or said; watch the recording and describe the task first.')
  if (tasks.length > 0) lines.push('', '## Requests heard', ...tasks.map((t) => `- [${clock(t.atMs ?? 0)}] ${t.text}`))
  if (m.links.length > 0) lines.push('', '## Links', ...m.links.map((l) => `- [${clock(l.atMs)}] ${l.url}`))
  if (m.bug) {
    lines.push('', '## Console and network (captured by the browser extension)', `- Environment: ${environmentLine(m.bug)}`,
      ...consoleErrorLines(m.bug).map((l) => `- ${l}`), ...failedRequestLines(m.bug).map((l) => `- ${l}`))
    if (m.bugCode) lines.push('', '## Code (stack frames and the failing step, mapped to the codebase)', ...codeLines(m.bugCode, () => '').slice(1, -1))
  }
  lines.push('', '## Material',
    `- Recording id: ${m.rec.id}${m.player ? ` (${m.player})` : ''}`,
    '- With the FormRec MCP server connected: formrec_get for chapters and code, formrec_ai_material for the full transcript and frames.',
    '- Frames are files in the recording folder; they are served at /api/recordings/<id>/<frame> on the running FormRec.',
    '', '## Done when', '- Every step above is handled, and you can say how you checked each one.')
  return lines.join('\n')
}

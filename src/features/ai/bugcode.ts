/**
 * Code-aware bug reports (wtdiff): the stack frames in a bug report's console errors, and the UI anchor of the step
 * that was failing, mapped to files and lines of the operator's codebase, with a snippet each. The report and the
 * issue made from it then say where in the code it happened.
 *
 * What is read is decided by the anchors rules (src/anchors/resolve.ts): only inside the codebase root the operator
 * gave (a root named by a recording counts only inside those roots), through links safely (a link out of the root is
 * refused, the file is opened without following links), never a secret-looking file. A frame is untrusted text from a
 * page: it only ever names a candidate path, which these rules then accept or refuse. Frames that point outside the
 * root are reported as refused and never read.
 */
import { readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BugReport } from '../extension/bugreport.js'
import type { Recording, ResolvedAnchor } from '../../model/recording.js'
import { confineRoot } from '../../anchors/codebase.js'
import { headCommit } from '../../anchors/git.js'
import { looksSecret, resolveAnchor, type CodebaseContext } from '../../anchors/resolve.js'

export const MAX_INDEX_FILES = 20_000
export const MAX_FRAMES = 16
export const MAX_FRAMES_PER_ENTRY = 10
export const MAX_SEARCH_FILES = 400

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '__pycache__', '.venv', 'venv', 'vendor', '.cache', '.turbo'])
const TEXT_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|py|rb|go|java|kt|cs|php|erb|hbs|ejs|rs|swift|dart|scala|lua|ex|exs)$/i
/** A built file's usual source: app.js was probably app.ts. */
const SOURCE_OF: Record<string, string[]> = { '.js': ['.ts', '.tsx', '.jsx'], '.jsx': ['.tsx'], '.mjs': ['.mts', '.ts'], '.cjs': ['.cts', '.ts'] }

export interface Frame {
  /** The function, when the stack named one. */
  fn?: string
  /** The file or address the frame names, without query or hash. */
  location: string
  line?: number
  column?: number
}

export interface CodeFrame {
  frame: Frame
  /** Which console entry it came from: its time on the recording's timeline. */
  atMs: number
  /** The anchor, when the frame mapped to a file of the codebase (or was refused). */
  anchor?: ResolvedAnchor
  /** The file is a built file and the line is the built file's; the source line may differ. */
  approximate?: boolean
}

export interface BugCode {
  /** The codebase root the frames were looked up in. */
  root: string
  commit?: string
  frames: CodeFrame[]
  /** How many frames named something that is not in the codebase (a library, another site). */
  unmatched: number
  /** The step that was failing, and the code its UI anchor and its code anchors point at. */
  step?: { stepId: string; title: string; anchors: ResolvedAnchor[] }
}

const V8 = /^\s*at\s+(?:(.*?)\s+\()?(.+?):(\d+)(?::(\d+))?\)?\s*$/
const GECKO = /^\s*(.*?)@(.+?):(\d+)(?::(\d+))?\s*$/
const BARE = /^\s*(\S+?):(\d+)(?::(\d+))?\s*$/

/** The frames in a stack trace (Chrome and Node "at fn (file:line:col)", Firefox and Safari "fn@file:line:col"). */
export function parseStack(stack: string): Frame[] {
  const out: Frame[] = []
  for (const text of stack.split('\n').slice(0, 60)) {
    const m = V8.exec(text) ?? GECKO.exec(text)
    if (m) out.push(frameOf(m[2]!, m[3]!, m[4], m[1]))
  }
  return out
}

function frameOf(location: string, line: string, column: string | undefined, fn: string | undefined): Frame {
  const clean = location.replace(/[?#].*$/, '')
  return { ...(fn && fn !== '<anonymous>' ? { fn: fn.trim().slice(0, 80) } : {}), location: clean.slice(0, 500), line: Number(line), ...(column ? { column: Number(column) } : {}) }
}

/** The frames of one console entry: its stack, else the address and line it came with. */
export function entryFrames(entry: BugReport['console'][number]): Frame[] {
  const fromStack = entry.stack ? parseStack(entry.stack) : []
  if (fromStack.length > 0) return fromStack.slice(0, MAX_FRAMES_PER_ENTRY)
  if (entry.url && entry.line) return [frameOf(entry.url, String(entry.line), undefined, undefined)]
  const bare = BARE.exec(entry.text.split('\n').find((l) => BARE.test(l)) ?? '')
  return bare ? [frameOf(bare[1]!, bare[2]!, bare[3], undefined)] : []
}

/** Every file below root as a relative path with forward slashes: no links followed, no secrets, bounded. */
export async function indexFiles(root: string): Promise<string[]> {
  const out: string[] = []
  const queue: [string, number][] = [[root, 0]]
  while (queue.length > 0 && out.length < MAX_INDEX_FILES) {
    const [dir, depth] = queue.shift()!
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.') && depth < 14) queue.push([full, depth + 1])
      } else if (e.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join('/')
        if (!looksSecret(rel)) out.push(rel)
      }
      if (out.length >= MAX_INDEX_FILES) break
    }
  }
  return out
}

type Where = { rel: string; approximate: boolean } | { outside: string } | undefined

/** Where in the codebase a frame's location is, if anywhere. */
export function whereIs(location: string, root: string, files: readonly string[]): Where {
  let text = location
  if (/^file:/i.test(text)) {
    try {
      text = fileURLToPath(text)
    } catch {
      return undefined
    }
  }
  if (/^(?:chrome|moz|safari|webkit)-extension:|^node:|^native$|^<|^\[native/i.test(text)) return undefined
  // A Windows drive path on another system's codebase is never inside it.
  if (/^[A-Za-z]:[\\/]/.test(text) && path.sep === '/') return { outside: text }
  if (path.isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text)) {
    const rel = path.relative(root, path.resolve(text))
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) ? { rel: rel.split(path.sep).join('/'), approximate: false } : { outside: text }
  }
  let pathname: string
  try {
    pathname = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? decodeURIComponent(new URL(text).pathname) : text
  } catch {
    return undefined
  }
  const segments = pathname.split('/').filter((s) => s !== '' && s !== '.' && s !== '..' && !s.includes('\0'))
  if (segments.length === 0) return undefined
  const set = new Set(files)
  for (let k = segments.length; k >= 1; k -= 1) {
    const suffix = segments.slice(-k).join('/')
    const ext = path.extname(suffix)
    for (const [candidate, approximate] of [[suffix, false], ...(SOURCE_OF[ext] ?? []).map((e) => [suffix.slice(0, suffix.length - ext.length) + e, true] as const)] as [string, boolean][]) {
      const hits = set.has(candidate) ? [candidate] : files.filter((f) => f.endsWith(`/${candidate}`))
      if (hits.length === 1 || (hits.length > 1 && k > 1)) return { rel: hits.sort((a, b) => a.length - b.length)[0]!, approximate }
    }
  }
  return undefined
}

async function contextFor(rec: Recording, roots: readonly string[]): Promise<(CodebaseContext & { root: string }) | undefined> {
  const named = rec.codebase?.root
  let root: string | undefined
  if (named) root = await confineRoot(named, roots).catch(() => undefined)
  if (!root) {
    for (const candidate of roots) {
      root = await realpath(candidate).catch(() => undefined)
      if (root) break
    }
  }
  if (!root) return undefined
  return { root, commit: await headCommit(root), repoUrl: rec.codebase?.repoUrl }
}

/** The chapter that was failing: the one that failed itself, else the one on screen at the first console error. */
export function failingChapter(rec: Recording, report: BugReport): Recording['chapters'][number] | undefined {
  const failed = rec.chapters.find((c) => c.error)
  if (failed) return failed
  const first = report.console.find((c) => c.level === 'error')
  return first ? rec.chapters.find((c) => first.atMs >= c.startMs && first.atMs < c.endMs) : undefined
}

function needleOf(ui: NonNullable<Recording['chapters'][number]['ui']>): string[] {
  const out: string[] = []
  const sel = ui.selector ?? ''
  const id = /\[data-testid=["']?([^"'\]]+)["']?\]/.exec(sel)?.[1] ?? /^#([\w-]+)$/.exec(sel)?.[1]
  if (id) out.push(id)
  if (ui.label) out.push(ui.label)
  return out.filter((n) => n.length >= 3 && n.length <= 80)
}

/**
 * Map a bug report to the codebase. Undefined when no root is available or there is nothing to map. `roots` are the
 * codebases the operator gave (anchors/codebase.ts allowedRoots); nothing outside them is read.
 */
export async function mapBugReport(report: BugReport, rec: Recording, roots: readonly string[]): Promise<BugCode | undefined> {
  const ctx = await contextFor(rec, roots)
  if (!ctx) return undefined
  const files = await indexFiles(ctx.root)
  const frames: CodeFrame[] = []
  let unmatched = 0
  const seen = new Set<string>()
  for (const entry of report.console.filter((c) => c.level === 'error')) {
    for (const frame of entryFrames(entry)) {
      const key = `${frame.location}:${frame.line}`
      if (seen.has(key) || frames.length >= MAX_FRAMES) continue
      seen.add(key)
      const where = whereIs(frame.location, ctx.root, files)
      if (!where) {
        unmatched += 1
        continue
      }
      if ('outside' in where) {
        frames.push({ frame, atMs: entry.atMs, anchor: await resolveAnchor({ path: where.outside }, ctx) })
        continue
      }
      const anchor = await resolveAnchor({ path: where.rel, ...(frame.line ? { line: frame.line } : {}), ...(frame.fn ? { note: frame.fn } : {}) }, ctx)
      frames.push({ frame, atMs: entry.atMs, anchor, ...(where.approximate ? { approximate: true } : {}) })
    }
  }
  const chapter = failingChapter(rec, report)
  const step = chapter ? await stepAnchors(chapter, ctx, files) : undefined
  if (frames.length === 0 && !step) return undefined
  return { root: ctx.root, commit: ctx.commit, frames, unmatched, ...(step ? { step } : {}) }
}

async function stepAnchors(chapter: Recording['chapters'][number], ctx: CodebaseContext, files: readonly string[]): Promise<BugCode['step'] | undefined> {
  const anchors: ResolvedAnchor[] = []
  // The step's own code anchors, resolved again against the codebase the operator has now.
  for (const a of chapter.code.slice(0, 4)) {
    const { path: p, line, endLine, symbol, note } = a
    anchors.push(await resolveAnchor({ path: p, line, endLine, symbol, note }, ctx))
  }
  // Its UI anchor (a test id, an id, a label): the first source file that has the text.
  let searched = 0
  for (const needle of chapter.ui ? needleOf(chapter.ui) : []) {
    if (anchors.length >= 5) break
    for (const rel of files.filter((f) => TEXT_EXT.test(f))) {
      if (searched >= MAX_SEARCH_FILES) break
      searched += 1
      const found = await resolveAnchor({ path: rel, symbol: needle, note: `UI anchor "${needle}"` }, ctx)
      if (found.status === 'ok') {
        anchors.push(found)
        break
      }
    }
  }
  return anchors.length > 0 ? { stepId: chapter.stepId, title: chapter.title, anchors } : undefined
}

/** Anchors that are shown with a snippet: the ones that resolved. */
export const resolved = (a: ResolvedAnchor | undefined): a is ResolvedAnchor => a?.status === 'ok'

/** The lines the report and the issue carry (Markdown): where in the code, with a snippet. Empty when there is nothing. */
export function codeLines(code: BugCode | undefined, heading: (title: string) => string): string[] {
  if (!code) return []
  const place = (a: ResolvedAnchor): string => `${a.path}${a.line ? `:${a.line}` : ''}`
  const lines: string[] = []
  const block = (a: ResolvedAnchor): void => {
    if (a.snippet) lines.push('  ```', ...a.snippet.split('\n').map((l) => `  ${l}`), '  ```')
  }
  const hits = code.frames.filter((f) => resolved(f.anchor))
  const refused = code.frames.filter((f) => f.anchor && !resolved(f.anchor))
  for (const f of hits) {
    const a = f.anchor!
    lines.push(`- ${place(a)}${f.frame.fn ? ` in ${f.frame.fn}` : ''}${f.approximate ? ' (a built file: the line may differ in the source)' : ''}${a.url ? ` ${a.url}` : ''}`)
    block(a)
  }
  if (code.step) {
    lines.push(`- Failing step: ${code.step.title}`)
    for (const a of code.step.anchors.filter(resolved)) {
      lines.push(`  - ${place(a)}${a.note ? ` (${a.note})` : ''}${a.url ? ` ${a.url}` : ''}`)
      block(a)
    }
  }
  if (refused.length > 0) lines.push(`- ${refused.length} frame${refused.length === 1 ? '' : 's'} named files outside the codebase or files that are never shown, and were not read`)
  if (code.unmatched > 0 && hits.length === 0) lines.push(`- ${code.unmatched} frame${code.unmatched === 1 ? '' : 's'} named code that is not in the codebase (libraries, other sites)`)
  return lines.length === 0 ? [] : [heading('Code'), ...lines, '']
}

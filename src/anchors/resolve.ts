/**
 * Resolve code anchors against a codebase: check the file is inside the root,
 * find a symbol's line, check the range, and cut a short snippet. Anchors are
 * never trusted: an agent can name any path, so nothing outside root is read.
 */
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { CodeAnchor } from '../model/walkthrough.js'
import type { ResolvedAnchor } from '../model/recording.js'
import { blobUrl } from './git.js'

export const SNIPPET_CONTEXT = 2
export const SNIPPET_MAX_LINES = 40
export const MAX_FILE_BYTES = 2 * 1024 * 1024

export interface CodebaseContext {
  root?: string
  commit?: string
  repoUrl?: string
}

/** Files an anchor may never show, even inside the codebase. */
const SECRET =
  /(^|\/)(\.env(\..*)?|\.envrc|\.git\/.*|\.(ssh|aws|gnupg|docker|kube|config)\/.*|\.npmrc|\.pypirc|\.netrc|\.git-credentials|[^/]*credentials[^/]*|[^/]*secret[^/]*\.(json|ya?ml|txt)|id_[a-z0-9]+|.*\.(pem|key|p12|pfx|keystore|jks))$/i

export function looksSecret(rel: string): boolean {
  return SECRET.test(rel.split(path.sep).join('/').replace(/^\.\//, ''))
}

const DEFINITION = /\b(function|class|const|let|var|def|type|interface|enum|struct|func|fn|impl|trait|export)\b/

/** The line (1-based) where symbol is most likely defined, or undefined. */
export function findSymbolLine(lines: readonly string[], symbol: string): number | undefined {
  const word = new RegExp(`(^|[^A-Za-z0-9_$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_$]|$)`)
  const hits = lines.flatMap((text, i) => (word.test(text) ? [i + 1] : []))
  const definition = hits.find((n) => DEFINITION.test(lines[n - 1] ?? ''))
  return definition ?? hits[0]
}

/** Lines [from, to] with SNIPPET_CONTEXT around them, numbered, capped. */
export function cutSnippet(lines: readonly string[], from: number, to: number): string {
  const start = Math.max(1, from - SNIPPET_CONTEXT)
  const end = Math.min(lines.length, to + SNIPPET_CONTEXT, start + SNIPPET_MAX_LINES - 1)
  const width = String(end).length
  return lines
    .slice(start - 1, end)
    .map((text, i) => `${String(start + i).padStart(width, ' ')}  ${text}`)
    .join('\n')
}

/** Resolve rel against root; undefined when it escapes root (also through links). */
export async function insideRoot(root: string, rel: string): Promise<string | undefined> {
  if (path.isAbsolute(rel) || rel.includes('\0')) return undefined
  const realRoot = await realpath(root)
  const joined = path.resolve(realRoot, rel)
  if (!isWithin(realRoot, joined)) return undefined
  try {
    const real = await realpath(joined)
    return isWithin(realRoot, real) ? real : undefined
  } catch {
    return joined
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

export async function resolveAnchor(anchor: CodeAnchor, ctx: CodebaseContext): Promise<ResolvedAnchor> {
  const base = { ...anchor, commit: ctx.commit }
  if (!ctx.root) return { ...base, status: 'no-codebase' }
  const file = await insideRoot(ctx.root, anchor.path)
  if (!file) return { ...base, status: 'outside-root' }
  if (looksSecret(path.relative(await realpath(ctx.root), file))) return { ...base, status: 'refused' }
  const lines = await readLines(file)
  if (!lines) return { ...base, status: 'missing-file' }
  const line = anchor.line ?? (anchor.symbol ? findSymbolLine(lines, anchor.symbol) : undefined)
  if (anchor.symbol && line === undefined) return { ...base, status: 'symbol-not-found' }
  const endLine = anchor.endLine ?? line
  if (line !== undefined && (line > lines.length || (endLine ?? line) > lines.length)) {
    return { ...base, status: 'line-out-of-range' }
  }
  const snippet = line === undefined ? cutSnippet(lines, 1, 1) : cutSnippet(lines, line, endLine ?? line)
  const url = blobUrl(ctx.repoUrl, ctx.commit, anchor.path, line, endLine)
  return { ...base, line, endLine, status: 'ok', snippet, url }
}

export function resolveAnchors(anchors: readonly CodeAnchor[], ctx: CodebaseContext): Promise<ResolvedAnchor[]> {
  return Promise.all(anchors.map((a) => resolveAnchor(a, ctx)))
}

async function readLines(file: string): Promise<string[] | undefined> {
  try {
    // O_NOFOLLOW: a link swapped in after the root check is not followed.
    // O_NONBLOCK: a FIFO cannot stall the open; fstat then refuses it.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    const handle = await open(file, flags)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined
      return (await handle.readFile('utf8')).split(/\r?\n/)
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

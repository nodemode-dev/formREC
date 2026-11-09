/**
 * Which codebases froom may read. The walkthrough names its codebase root,
 * and walkthroughs come from agents, so the root alone proves nothing: it
 * must sit inside a root the operator gave (--codebase, FROOM_CODEBASES, or
 * by default the folder froom was started in).
 */
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { headCommit } from './git.js'
import type { CodebaseContext } from './resolve.js'

export class CodebaseRefused extends Error {}

/** Allowed roots from flags, then FROOM_CODEBASES, else the working folder. */
export function allowedRoots(flags: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string[] {
  const fromEnv = (env.FROOM_CODEBASES ?? '').split(path.delimiter).filter(Boolean)
  const chosen = flags.length > 0 ? flags : fromEnv.length > 0 ? fromEnv : [cwd]
  return chosen.map((r) => path.resolve(cwd, r))
}

/** The real path of root when it lies inside an allowed root; throws otherwise. */
export async function confineRoot(root: string, allowed: readonly string[]): Promise<string> {
  const real = await realpath(path.resolve(root)).catch(() => {
    throw new CodebaseRefused(`codebase root ${root} does not exist`)
  })
  for (const candidate of allowed) {
    const base = await realpath(candidate).catch(() => undefined)
    if (!base) continue
    const rel = path.relative(base, real)
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return real
  }
  throw new CodebaseRefused(
    `codebase root ${root} is outside the codebases froom was given (${allowed.join(', ')}); start froom with --codebase DIR or FROOM_CODEBASES`,
  )
}

export async function codebaseContext(
  codebase: { root: string; repoUrl?: string } | undefined,
  allowed: readonly string[],
): Promise<CodebaseContext> {
  if (!codebase) return {}
  const root = await confineRoot(codebase.root, allowed)
  return { root, commit: await headCommit(root), repoUrl: codebase.repoUrl }
}

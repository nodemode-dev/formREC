/**
 * Which codebases formrec may read. The walkthrough names its codebase root,
 * and walkthroughs come from agents, so the root alone proves nothing: it
 * must sit inside a root the operator gave (--codebase, FORMREC_CODEBASES, or
 * by default the folder formrec was started in).
 */
import { realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { headCommit } from './git.js'
import type { CodebaseContext } from './resolve.js'

export class CodebaseRefused extends Error {}

/** Folders that hold credentials or repository internals; never a codebase, never inside one's path. */
const SECRET_DIRS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.config'])

export function hasSecretSegment(rel: string): boolean {
  return rel.split(/[\\/]+/).some((segment) => SECRET_DIRS.has(segment.toLowerCase()))
}

/**
 * Allowed roots from flags, then FORMREC_CODEBASES, else the working folder,
 * except when that folder is the file system root or the home folder: then
 * nothing is allowed until a root is given.
 */
export function allowedRoots(
  flags: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  home = os.homedir(),
): string[] {
  const fromEnv = (env.FORMREC_CODEBASES ?? '').split(path.delimiter).filter(Boolean)
  if (flags.length > 0 || fromEnv.length > 0) {
    return (flags.length > 0 ? flags : fromEnv).map((r) => path.resolve(cwd, r))
  }
  const here = path.resolve(cwd)
  return here === path.parse(here).root || here === path.resolve(home) ? [] : [here]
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
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      // The secret filter judges paths below the root, so the root itself must not sit in a secret folder.
      if (hasSecretSegment(rel)) throw new CodebaseRefused(`codebase root ${root} is inside a secret folder`)
      return real
    }
  }
  throw new CodebaseRefused(
    `codebase root ${root} is outside the codebases formrec was given (${allowed.join(', ')}); start formrec with --codebase DIR or FORMREC_CODEBASES`,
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

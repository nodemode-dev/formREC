/**
 * Where an agent's library import and export may reach: the same granted folders as the documents feature's packages
 * (documents/service.ts `agentRoots`: the home folder and the temporary folder), never the FormREC data folder, never a
 * hidden folder or a secret-looking name, and only through the real path (a link cannot lead outside).
 */
import { realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { looksSecret } from '../../anchors/resolve.js'

export class AgentPathError extends Error {}

function inside(file: string, root: string): boolean {
  const rel = path.relative(root, file)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

const expand = (given: string): string => (given === '~' || given.startsWith('~/') ? path.join(os.homedir(), given.slice(1)) : given)

/**
 * The real path of `given` when it is inside a granted root and outside the data folder; throws a sentence otherwise.
 * `reads`: a folder that holds the data folder is refused too (importing it would walk FormREC's own recordings).
 */
export async function grantedPath(given: string, dataDir: string, roots: readonly string[], reads = false): Promise<string> {
  const full = expand(given)
  if (!path.isAbsolute(full) || /[\0\r\n]/.test(full)) throw new AgentPathError(`${given} is not an absolute path; give one such as ~/Movies/clip.mp4`)
  const real = await realpath(full).catch(() => { throw new AgentPathError(`${given} does not exist`) })
  const granted = await Promise.all(roots.map((r) => realpath(r).catch(() => path.resolve(r))))
  if (!granted.some((r) => inside(real, r))) {
    throw new AgentPathError(`FormREC lets an agent reach files under ${roots.join(' or ')} only, and ${given} is outside them. Ask the person to move it there, or to use File, Import in the window.`)
  }
  const data = await realpath(dataDir).catch(() => path.resolve(dataDir))
  if (inside(real, data) || (reads && inside(data, real))) throw new AgentPathError(`${given} is FormREC's own data folder or holds it; choose a folder outside it`)
  const parts = path.relative(granted.find((r) => inside(real, r)) ?? '/', real).split(path.sep).filter(Boolean)
  if (parts.some((p) => p.startsWith('.') || looksSecret(p))) throw new AgentPathError(`${given} is in a hidden folder or has a name FormREC does not open for agents`)
  return real
}

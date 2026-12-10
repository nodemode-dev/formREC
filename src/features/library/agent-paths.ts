/**
 * Where an agent's library import and export may reach: the same granted folders as the documents feature's packages
 * (`agentRoots`: the home folder and the temporary folder), never a FormREC data folder (this one,
 * the profiles' home, or any profile's folder, workspace/profiles.ts), never a
 * hidden folder or a secret-looking name, and only through the real path (a link cannot lead outside).
 * A leaf module: it imports no feature's index, so library/mcp.ts can use it without an import cycle through
 * documents (documents/package.ts imports the features list).
 */
import { realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { looksSecret } from '../../anchors/resolve.js'
import { readProfiles } from '../workspace/profiles.js'

/** Where an agent may read and write packages and library files: the person's home folder and the temporary folder. */
export function agentRoots(): string[] {
  return [os.homedir(), os.tmpdir()]
}

export class AgentPathError extends Error {}

function inside(file: string, root: string): boolean {
  const rel = path.relative(root, file)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

const expand = (given: string): string => (given === '~' || given.startsWith('~/') ? path.join(os.homedir(), given.slice(1)) : given)

/** Every FormREC data folder this install knows: this one, the profiles' home and each profile's folder, by real path. */
async function dataFolders(dataDir: string): Promise<string[]> {
  const profiles = await readProfiles(dataDir, new Date(), false).catch(() => undefined)
  const all = [dataDir, ...(profiles ? [profiles.home, ...profiles.list.profiles.map((p) => p.dir)] : [])]
  return Promise.all([...new Set(all.map((d) => path.resolve(d)))].map((d) => realpath(d).catch(() => d)))
}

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
  if ((await dataFolders(dataDir)).some((data) => inside(real, data) || (reads && inside(data, real)))) {
    throw new AgentPathError(`${given} is one of FormREC's own data folders or holds one; choose a folder outside them`)
  }
  const parts = path.relative(granted.find((r) => inside(real, r)) ?? '/', real).split(path.sep).filter(Boolean)
  if (parts.some((p) => p.startsWith('.') || looksSecret(p))) throw new AgentPathError(`${given} is in a hidden folder or has a name FormREC does not open for agents`)
  return real
}

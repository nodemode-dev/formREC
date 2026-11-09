import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** The commit checked out at root, or undefined when root is not a git work tree. */
export async function headCommit(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', ['-C', root, 'rev-parse', 'HEAD'], { timeout: 5_000 })
    const sha = stdout.trim()
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined
  } catch {
    return undefined
  }
}

/** A browsable link to a file range on a forge that uses GitHub's blob URLs. */
export function blobUrl(
  repoUrl: string | undefined,
  commit: string | undefined,
  path: string,
  line?: number,
  endLine?: number,
): string | undefined {
  if (!repoUrl || !commit) return undefined
  const base = repoUrl.replace(/\/+$/, '').replace(/\.git$/, '')
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  const range = line === undefined ? '' : endLine && endLine !== line ? `#L${line}-L${endLine}` : `#L${line}`
  return `${base}/blob/${commit}/${encoded}${range}`
}

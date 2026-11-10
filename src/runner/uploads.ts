/**
 * Files an upload action may send. A walkthrough names files relative to the upload folder, which the operator
 * chooses: FORMREC_UPLOADS, else <data>/runner/uploads. Each file must resolve, through symlinks, to a regular file
 * inside that folder and must not look like a secret.
 */
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { looksSecret } from '../anchors/resolve.js'
import { hasSecretSegment } from '../anchors/codebase.js'

export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024

export function uploadDir(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.FORMREC_UPLOADS ?? path.join(dataDir, 'runner', 'uploads'))
}

/** The real paths of the named files, or a readable error naming the first file that is refused. */
export async function confineUploads(names: readonly string[], dir: string): Promise<string[]> {
  const base = await realpath(dir).catch(() => {
    throw new Error(`the upload folder ${dir} does not exist; put the files to upload there (or set FORMREC_UPLOADS)`)
  })
  const out: string[] = []
  for (const name of names) {
    const real = await realpath(path.resolve(base, name)).catch(() => {
      throw new Error(`upload file ${name} is not in the upload folder`)
    })
    const rel = path.relative(base, real)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`upload file ${name} is outside the upload folder`)
    if (looksSecret(rel) || hasSecretSegment(rel)) throw new Error(`upload file ${name} looks like a secret; formrec will not send it`)
    const info = await stat(real)
    if (!info.isFile()) throw new Error(`upload file ${name} is not a regular file`)
    if (info.size > UPLOAD_MAX_BYTES) throw new Error(`upload file ${name} is larger than ${UPLOAD_MAX_BYTES} bytes`)
    out.push(real)
  }
  return out
}

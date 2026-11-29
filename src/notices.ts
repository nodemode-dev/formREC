import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** THIRD-PARTY-NOTICES.txt (setup/notices.mjs): at the repository root, and in the desktop app beside package.json. */
export const NOTICES_NAME = 'THIRD-PARTY-NOTICES.txt'
/** The file is about 1 MiB; anything far larger is not the file this build wrote. */
export const NOTICES_CAP = 16 * 1024 * 1024

/** Where the notices sit: the folder that holds package.json (two folders up from dist/src, one from src). */
export function noticesCandidates(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return ['..', '../..'].map((up) => path.resolve(here, up, NOTICES_NAME))
}

/** The notices text, or undefined when this build has none (or the file is larger than the cap). */
export async function readNotices(file?: string): Promise<string | undefined> {
  for (const candidate of file ? [file] : noticesCandidates()) {
    try {
      const text = await readFile(candidate, 'utf8')
      return text.length > NOTICES_CAP ? undefined : text
    } catch {
      // try the next one
    }
  }
  return undefined
}

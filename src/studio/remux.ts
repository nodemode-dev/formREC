/**
 * Browser-recorded WebM has no duration and no seek index. When FFmpeg is on
 * the machine (FORMREC_FFMPEG or the PATH), a stream copy writes both; the
 * pictures and sound are not re-encoded. Without FFmpeg the file is kept as
 * it is and the player scans it instead.
 */
import { execFile } from 'node:child_process'
import { rename, rm, stat } from 'node:fs/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)

export function ffmpegPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.FORMREC_FFMPEG || 'ffmpeg'
}

/** True when the file was rewritten with an index. */
export async function makeSeekable(file: string, ffmpeg = ffmpegPath()): Promise<boolean> {
  const out = `${file}.seekable.webm`
  try {
    // The input came over the network: force the Matroska demuxer and allow
    // only local files, so a crafted file cannot make FFmpeg open anything else.
    const args = ['-v', 'error', '-y', '-protocol_whitelist', 'file', '-f', 'matroska', '-i', file, '-c', 'copy', '-f', 'webm', out]
    await run(ffmpeg, args, { timeout: 10 * 60_000 })
    if ((await stat(out)).size === 0) throw new Error('empty output')
    await rename(out, file)
    return true
  } catch {
    await rm(out, { force: true })
    return false
  }
}

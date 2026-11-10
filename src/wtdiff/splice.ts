/**
 * Join pieces of video into one (wtdiff re-record): ranges cut from the old recording and segments recorded just now,
 * in step order, encoded once with the recorder's own VP9 settings so the result looks like any other recording.
 * Only local files and numbers reach FFmpeg's arguments.
 */
import { spawn } from 'node:child_process'
import { DEFAULT_FPS, VP9_CRF } from '../runner/capture.js'
import { ffmpegPath } from '../studio/remux.js'

export type Piece = { kind: 'old'; fromMs: number; toMs: number } | { kind: 'new'; file: string }

export interface SpliceOptions {
  old: string
  pieces: readonly Piece[]
  out: string
  width: number
  height: number
  fps?: number
  ffmpeg?: string
}

const sec = (ms: number): string => (Math.max(0, ms) / 1000).toFixed(3)

/** The FFmpeg arguments that join the pieces; separate from running them so they can be tested. */
export function spliceArgs(o: SpliceOptions): string[] {
  const fps = o.fps ?? DEFAULT_FPS
  const olds = o.pieces.filter((p) => p.kind === 'old')
  const inputs = ['-i', o.old, ...o.pieces.flatMap((p) => (p.kind === 'new' ? ['-i', p.file] : []))]
  const shape = `scale=${o.width}:${o.height}:flags=lanczos,fps=${fps},setsar=1,format=yuv420p`
  const graph: string[] = []
  if (olds.length > 0) graph.push(`[0:v]split=${olds.length}${olds.map((_, i) => `[o${i}]`).join('')}`)
  let oldAt = 0
  let newAt = 1
  const labels = o.pieces.map((p, i) => {
    if (p.kind === 'old') {
      graph.push(`[o${oldAt}]trim=start=${sec(p.fromMs)}:end=${sec(p.toMs)},setpts=PTS-STARTPTS,${shape}[v${i}]`)
      oldAt += 1
    } else {
      graph.push(`[${newAt}:v]setpts=PTS-STARTPTS,${shape}[v${i}]`)
      newAt += 1
    }
    return `[v${i}]`
  })
  graph.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=0[out]`)
  return [
    '-hide_banner', '-loglevel', 'error', '-y', ...inputs,
    '-filter_complex', graph.join(';'), '-map', '[out]',
    '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(VP9_CRF),
    '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-g', String(fps * 4),
    '-an', o.out,
  ]
}

export function splice(o: SpliceOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(o.ffmpeg ?? ffmpegPath(), spliceArgs(o), { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString()
    })
    child.on('error', (e) => reject(new Error(`FFmpeg could not start: ${e.message}`)))
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`FFmpeg could not join the video: ${stderr.trim().split('\n')[0] ?? code}`))))
  })
}

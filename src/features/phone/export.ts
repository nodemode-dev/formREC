/**
 * Walkthrough layouts for a phone take, made on export only (the master keeps the phone's picture at its native size
 * and frame rate): the phone centred on a blurred fill of itself (portrait, 1080 x 1920), the phone in a plain device
 * frame (portrait, or centred in 1920 x 1080), or the phone beside the presenter's camera (1920 x 1080). The sound is
 * every sound track of the take (microphone, phone audio) mixed at its place on the timeline. FFmpeg does the work;
 * the copy is written beside the recording as phone-export-<layout>.mp4 and downloaded from the phone routes.
 */
import { spawn } from 'node:child_process'
import { rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { findPhoneFfmpeg } from './discover.js'

export const LAYOUTS = ['portrait-blur', 'portrait-frame', 'landscape-frame', 'beside-camera'] as const
export type PhoneLayout = (typeof LAYOUTS)[number]
export const EXPORT_FILES = /^phone-export-(portrait-blur|portrait-frame|landscape-frame|beside-camera)\.mp4$/

export class ExportError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export function exportFile(library: Library, id: string, layout: PhoneLayout): string {
  return path.join(library.folder(id), `phone-export-${layout}.mp4`)
}

const BG = '0x1d1f24'
/** A plain device frame: a dark bezel and a thin lighter edge around the picture. */
const frame = (w: number, h: number): string => `scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease,pad=iw+44:ih+44:22:22:color=0x0c0c0e,pad=iw+6:ih+6:3:3:color=0x3b3d44`

/** The video filter graph for a layout; input 0 is the phone picture, input 1 the camera when there is one. Output [v]. */
export function videoGraph(layout: PhoneLayout, camera: boolean): string {
  switch (layout) {
    case 'portrait-blur':
      return '[0:v]split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=28:2,eq=brightness=-0.08[bg];'
        + '[b]scale=1080:1920:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]'
    case 'portrait-frame':
      return `[0:v]${frame(960, 1740)}[ph];color=c=${BG}:s=1080x1920:r=30[bg];[bg][ph]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p[v]`
    case 'landscape-frame':
      return `[0:v]${frame(1600, 960)}[ph];color=c=${BG}:s=1920x1080:r=30[bg];[bg][ph]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p[v]`
    case 'beside-camera':
      return camera
        ? `[0:v]${frame(900, 960)}[ph];[1:v]scale=840:-2[cam];color=c=${BG}:s=1920x1080:r=30[bg];[bg][ph]overlay=(960-w)/2:(H-h)/2:shortest=1[l];[l][cam]overlay=960+(960-w)/2:(H-h)/2:eof_action=pass,format=yuv420p[v]`
        : videoGraph('landscape-frame', false)
  }
}

interface Input { file: string; offsetMs: number }

/** The FFmpeg arguments: inputs placed on the phone picture's timeline, sound tracks mixed, H.264 and AAC out. */
export function exportArgs(phone: Input, camera: Input | undefined, sounds: Input[], layout: PhoneLayout, durationMs: number, out: string): string[] {
  const shift = (i: Input): string[] => (i.offsetMs === phone.offsetMs ? [] : ['-itsoffset', ((i.offsetMs - phone.offsetMs) / 1000).toFixed(3)])
  const useCamera = layout === 'beside-camera' && camera !== undefined
  const inputs = [phone, ...(useCamera ? [camera!] : []), ...sounds]
  const args = ['-hide_banner', '-v', 'error', '-y', '-protocol_whitelist', 'file']
  for (const i of inputs) args.push(...shift(i), '-i', i.file)
  const first = useCamera ? 2 : 1
  const mix = sounds.length
    ? `;${sounds.map((_, k) => `[${first + k}:a]`).join('')}amix=inputs=${sounds.length}:duration=longest:normalize=0[a]`
    : ''
  args.push('-filter_complex', videoGraph(layout, useCamera) + mix, '-map', '[v]', ...(sounds.length ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '192k'] : []))
  args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-r', '30', '-t', (durationMs / 1000).toFixed(3), '-movflags', '+faststart', '-f', 'mp4', out)
  return args
}

/** The phone's picture in a recording: the screen track a phone wrote ("Phone"), else the first screen track. */
export function phoneTracks(rec: Recording): { phone?: Recording['tracks'][number]; camera?: Recording['tracks'][number]; sounds: Recording['tracks'] } {
  const tracks = rec.tracks ?? []
  const phone = tracks.find((t) => t.kind === 'screen' && t.person === 'Phone') ?? tracks.find((t) => t.kind === 'screen')
  return { phone, camera: tracks.find((t) => t.kind === 'camera'), sounds: tracks.filter((t) => t.kind === 'mic') }
}

export async function exportPhoneTake(library: Library, id: string, layout: PhoneLayout): Promise<{ layout: PhoneLayout; bytes: number; url: string }> {
  const rec = await library.get(id)
  if (!rec) throw new ExportError(404, 'no such recording')
  const { phone, camera, sounds } = phoneTracks(rec)
  if (!phone) throw new ExportError(409, 'this recording has no phone or screen picture to lay out')
  const ffmpeg = await findPhoneFfmpeg()
  if (!ffmpeg) throw new ExportError(424, 'phone layouts need FFmpeg (brew install ffmpeg, or set FORMREC_FFMPEG)')
  const dir = library.folder(id)
  const at = (t: { file: string; offsetMs: number }): Input => ({ file: path.join(dir, t.file), offsetMs: t.offsetMs })
  const out = exportFile(library, id, layout)
  const part = `${out}.part.mp4`
  const args = exportArgs(at(phone), camera && at(camera), sounds.map(at), layout, phone.durationMs || rec.durationMs, part)
  const failure = await new Promise<string | undefined>((resolve) => {
    let err = ''
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    p.stderr.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-2000) })
    p.on('error', (e) => resolve(e.message))
    p.on('close', (code) => resolve(code === 0 ? undefined : err.trim().split('\n').pop() || `FFmpeg exited with ${code}`))
  })
  if (failure) {
    await rm(part, { force: true })
    throw new ExportError(502, `the layout could not be made: ${failure}`)
  }
  await rename(part, out)
  return { layout, bytes: (await stat(out)).size, url: `/api/phone/recordings/${encodeURIComponent(id)}/export/${layout}` }
}

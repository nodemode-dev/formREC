/** Small real media for the edit tests, made with FFmpeg, and a library holding a studio take and a walkthrough. */
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'

export const FFMPEG = process.env.FORMREC_FFMPEG || 'ffmpeg'

export function ff(...args: string[]): void {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args])
}

/** A studio take (screen, camera, a microphone with a 2 s pause), a walkthrough with no sound, and a short clip file. */
export async function editLibrary(): Promise<{ library: Library; studio: string; walk: string; dir: string; clip: string; music: string; png: string }> {
  const dir = await tempDir('formrec-edit-')
  const library = new Library(dir)
  const studio = 'studio-take'
  const folder = await library.prepare(studio)
  ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=15:d=6', '-c:v', 'libvpx', '-b:v', '300k', path.join(folder, 'track-host-screen.webm'))
  ff('-f', 'lavfi', '-i', 'smptebars=s=160x120:r=15:d=6', '-c:v', 'libvpx', '-b:v', '200k', path.join(folder, 'track-host-camera.webm'))
  // Speech-like tone for 2 s, silence for 2 s, tone for 2 s.
  ff('-f', 'lavfi', '-i', "aevalsrc='if(between(t,2,4),0,0.4*sin(2*PI*440*t))':s=48000:d=6", '-c:a', 'libvorbis', '-f', 'webm', path.join(folder, 'track-host-mic.webm'))
  const track = (id: string, kind: 'screen' | 'camera' | 'mic') => ({ id, kind, person: 'Host', host: true, file: `track-${id}.webm`, offsetMs: 0, durationMs: 6000, bytes: 1, complete: true })
  await library.save({
    formrec: 1, id: studio, title: 'Studio take', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'screen',
    video: 'track-host-screen.webm', tracks: [track('host-screen', 'screen'), track('host-camera', 'camera'), track('host-mic', 'mic')], durationMs: 6000,
    chapters: [{ stepId: 'a', title: 'Start', say: 'Hello and welcome to the tour', startMs: 0, endMs: 3000, code: [] }, { stepId: 'b', title: 'End', say: 'That is all', startMs: 3000, endMs: 6000, code: [] }],
  })
  await writeFile(path.join(folder, 'transcripts.json'), JSON.stringify({
    language: 'en',
    words: [
      { text: 'Hello', startMs: 100, endMs: 500 }, { text: 'um', startMs: 600, endMs: 900 }, { text: 'this', startMs: 1000, endMs: 1300 },
      { text: 'is', startMs: 1300, endMs: 1500 }, { text: 'is', startMs: 1550, endMs: 1800 }, { text: 'uh', startMs: 4200, endMs: 4500, filler: true },
      { text: 'done', startMs: 4600, endMs: 5200 },
    ],
    segments: [],
  }))
  const walk = 'walk-tour'
  const wf = await library.prepare(walk)
  ff('-f', 'lavfi', '-i', 'testsrc=s=320x180:r=15:d=3', '-c:v', 'libvpx', '-b:v', '200k', path.join(wf, 'video.webm'))
  await library.save({ formrec: 1, id: walk, title: 'Tour', summary: '', source: 'agent', createdAt: '2026-11-10T09:00:00.000Z', video: 'video.webm', durationMs: 3000, chapters: [{ stepId: 'x', title: 'X', say: 'A tour', startMs: 0, endMs: 3000, code: [] }] })
  const clip = path.join(dir, 'clip.mov')
  ff('-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=15:d=2', '-f', 'lavfi', '-i', 'sine=f=880:d=2', '-shortest', '-c:v', 'libx264', '-c:a', 'aac', clip)
  const music = path.join(dir, 'music.wav')
  ff('-f', 'lavfi', '-i', 'sine=f=220:d=3', music)
  const png = path.join(dir, 'thumb.png')
  ff('-f', 'lavfi', '-i', 'color=c=blue:s=300x200', '-frames:v', '1', png)
  return { library, studio, walk, dir, clip, music, png }
}

/** Duration and streams of a file, from FFmpeg's own report. */
export function describeMedia(file: string): { durationMs: number; video?: string; audio: boolean } {
  let text = ''
  try {
    execFileSync(FFMPEG, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (error) {
    text = String((error as { stderr?: Buffer }).stderr ?? '')
  }
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(text)
  return {
    durationMs: d ? Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000) : 0,
    video: /Video: ([^\n]+)/.exec(text)?.[1],
    audio: /Audio:/.test(text),
  }
}

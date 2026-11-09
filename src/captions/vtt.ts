import type { Chapter } from '../model/recording.js'

/** mm:ss.mmm or hh:mm:ss.mmm as WebVTT wants it. */
export function vttTime(ms: number): string {
  const total = Math.max(0, Math.round(ms))
  const h = Math.floor(total / 3_600_000)
  const m = Math.floor((total % 3_600_000) / 60_000)
  const s = Math.floor((total % 60_000) / 1000)
  const milli = total % 1000
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(milli, 3)}`
}

function cueText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/-->/g, '->').replace(/\n\s*\n+/g, '\n').trim()
}

/** Captions: one cue per chapter that says something. */
export function captionsVtt(chapters: readonly Chapter[]): string {
  const cues = chapters
    .filter((c) => c.say.trim() !== '' && c.endMs > c.startMs)
    .map((c) => `${c.stepId}\n${vttTime(c.startMs)} --> ${vttTime(c.endMs)}\n${cueText(c.say)}`)
  return ['WEBVTT', '', ...cues.flatMap((cue) => [cue, ''])].join('\n')
}

/** Chapter track: one cue per chapter with its title. */
export function chaptersVtt(chapters: readonly Chapter[]): string {
  const cues = chapters
    .filter((c) => c.endMs > c.startMs)
    .map((c) => `${c.stepId}\n${vttTime(c.startMs)} --> ${vttTime(c.endMs)}\n${cueText(c.title)}`)
  return ['WEBVTT', '', ...cues.flatMap((cue) => [cue, ''])].join('\n')
}

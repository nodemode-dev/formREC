/**
 * Transcript files: WebVTT, SubRip and plain text, written from segments and read back from what people import.
 * Imported cues carry no word timings, so each cue's time is spread over its words by their length.
 */
import type { Segment, Transcript, Word } from './schema.js'

const pad = (n: number, w = 2): string => String(n).padStart(w, '0')

function parts(ms: number): [number, number, number, number] {
  const total = Math.max(0, Math.round(ms))
  return [Math.floor(total / 3_600_000), Math.floor((total % 3_600_000) / 60_000), Math.floor((total % 60_000) / 1000), total % 1000]
}

export function vttTime(ms: number): string {
  const [h, m, s, milli] = parts(ms)
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(milli, 3)}`
}

export function srtTime(ms: number): string {
  const [h, m, s, milli] = parts(ms)
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(milli, 3)}`
}

/** One cue's text: no blank lines (they end a cue), no "-->" (it starts one). */
function cueText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/-->/g, '->').replace(/\n\s*\n+/g, '\n').trim()
}

function shown(segments: readonly Segment[]): Segment[] {
  return segments.filter((s) => s.text.trim() !== '' && s.endMs > s.startMs)
}

export function toVtt(segments: readonly Segment[]): string {
  const cues = shown(segments).map((s, i) => {
    // A speaker is a WebVTT voice span; "<" and "&" in the text are escaped so a player never reads them as tags.
    const text = cueText(s.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const voice = s.speaker ? `<v ${s.speaker.replace(/[<>&\n]/g, ' ')}>` : ''
    return `${i + 1}\n${vttTime(s.startMs)} --> ${vttTime(s.endMs)}\n${voice}${text}`
  })
  return ['WEBVTT', '', ...cues.flatMap((c) => [c, ''])].join('\n')
}

export function toSrt(segments: readonly Segment[]): string {
  return shown(segments)
    .map((s, i) => `${i + 1}\n${srtTime(s.startMs)} --> ${srtTime(s.endMs)}\n${s.speaker ? `${s.speaker}: ` : ''}${cueText(s.text)}\n`)
    .join('\n')
}

/** Plain text with a timestamp per segment, and the speaker when it changes; what Copy puts on the clipboard. */
export function toText(segments: readonly Segment[], opts: { times?: boolean } = {}): string {
  const times = opts.times ?? true
  let last: string | undefined
  const lines: string[] = []
  for (const s of shown(segments)) {
    const who = s.speaker && s.speaker !== last ? `${s.speaker}: ` : ''
    last = s.speaker ?? last
    const [h, m, sec] = parts(s.startMs)
    const stamp = times ? `[${h > 0 ? `${h}:${pad(m)}` : String(m)}:${pad(sec)}] ` : ''
    lines.push(`${stamp}${who}${cueText(s.text).replace(/\n/g, ' ')}`)
  }
  return lines.length ? `${lines.join('\n')}\n` : ''
}

/** Group words into caption-sized segments: a new one at a speaker change, a sentence end, a pause, or a full line. */
export function segmentsFromWords(words: readonly Word[], opts: { maxChars?: number; maxMs?: number; gapMs?: number } = {}): Segment[] {
  const maxChars = opts.maxChars ?? 84
  const maxMs = opts.maxMs ?? 6000
  const gapMs = opts.gapMs ?? 900
  const out: Segment[] = []
  let cur: Word[] = []
  const flush = (): void => {
    if (cur.length === 0) return
    const first = cur[0]!
    const text = cur.map((w) => w.text).join(' ').replace(/\s+([,.;:!?])/g, '$1')
    out.push({ startMs: first.startMs, endMs: Math.max(first.startMs, cur[cur.length - 1]!.endMs), text, ...(first.speaker ? { speaker: first.speaker } : {}) })
    cur = []
  }
  for (const w of words) {
    const prev = cur[cur.length - 1]
    if (prev) {
      const length = cur.reduce((n, x) => n + x.text.length + 1, 0) + w.text.length
      if (w.speaker !== prev.speaker || w.startMs - prev.endMs > gapMs || length > maxChars || w.endMs - cur[0]!.startMs > maxMs) flush()
    }
    cur.push(w)
    if (/[.!?]["')\]]?$/.test(w.text) && cur.reduce((n, x) => n + x.text.length + 1, 0) > 24) flush()
  }
  flush()
  return out
}

/** Words for a cue whose words have no times of their own: its span shared out by each word's length. */
export function spreadWords(cue: { startMs: number; endMs: number; text: string; speaker?: string }): Word[] {
  const tokens = cue.text.split(/\s+/).filter(Boolean).map((t) => t.slice(0, 200))
  if (tokens.length === 0) return []
  const span = Math.max(0, cue.endMs - cue.startMs)
  const weights = tokens.map((t) => t.length + 1)
  const total = weights.reduce((a, b) => a + b, 0)
  let at = cue.startMs
  return tokens.map((text, i) => {
    const startMs = Math.round(at)
    at += (span * weights[i]!) / total
    const endMs = i === tokens.length - 1 ? cue.endMs : Math.round(at)
    return { text, startMs, endMs, ...(cue.speaker ? { speaker: cue.speaker } : {}) }
  })
}

export interface Cue { startMs: number; endMs: number; text: string; speaker?: string }

function parseTime(text: string): number | undefined {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(text.trim())
  if (!m) return undefined
  return Number(m[1] ?? 0) * 3_600_000 + Number(m[2]) * 60_000 + Number(m[3]) * 1000 + Number(m[4]!.padEnd(3, '0'))
}

const TIMING = /^\s*(\S+)\s+-->\s+(\S+)/

/** WebVTT or SubRip cues; tags are dropped (text is never HTML), a voice span becomes the speaker. */
export function parseCues(text: string): Cue[] {
  const blocks = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n\s*\n/)
  const cues: Cue[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    const at = lines.findIndex((l) => TIMING.test(l))
    if (at < 0) continue
    const m = TIMING.exec(lines[at]!)!
    const startMs = parseTime(m[1]!)
    const endMs = parseTime(m[2]!)
    if (startMs === undefined || endMs === undefined || endMs < startMs) continue
    let body = lines.slice(at + 1).join(' ').trim()
    let speaker: string | undefined
    const voice = /^<v(?:\.[^ >]*)?\s+([^>]{1,80})>/.exec(body)
    if (voice) speaker = voice[1]!.trim()
    body = body.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
    if (body) cues.push({ startMs, endMs, text: body.slice(0, 5000), ...(speaker ? { speaker } : {}) })
  }
  return cues
}

/**
 * Plain text: lines with an optional [m:ss] or [h:mm:ss] stamp (what toText writes). Lines without stamps share the
 * recording's length evenly, by their length.
 */
export function parsePlain(text: string, durationMs: number): Cue[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean)
  const stamped = lines.map((l) => {
    const m = /^\[?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]?\s+(.*)$/.exec(l)
    return m ? { at: Number(m[1] ?? 0) * 3_600_000 + Number(m[2]) * 60_000 + Number(m[3]) * 1000, text: m[4]! } : { at: undefined, text: l }
  })
  const total = Math.max(1000, durationMs)
  if (stamped.every((s) => s.at !== undefined)) {
    return stamped.map((s, i) => ({ startMs: s.at!, endMs: Math.max(s.at!, stamped[i + 1]?.at ?? Math.max(total, s.at! + 3000)), text: s.text.slice(0, 5000) }))
  }
  const weights = stamped.map((s) => s.text.length + 1)
  const sum = weights.reduce((a, b) => a + b, 0)
  let at = 0
  return stamped.map((s, i) => {
    const startMs = Math.round(at)
    at += (total * weights[i]!) / sum
    return { startMs, endMs: Math.round(at), text: s.text.slice(0, 5000) }
  })
}

/** What kind of file a person gave: by its first line, not by its name. */
export function sniff(text: string): 'vtt' | 'srt' | 'txt' {
  const head = text.replace(/^﻿/, '').trimStart()
  if (head.startsWith('WEBVTT')) return 'vtt'
  if (/^\d+\s*\n\s*\d{1,2}:\d{2}:\d{2},\d{3}\s+-->/.test(head.replace(/\r\n?/g, '\n'))) return 'srt'
  return 'txt'
}

export function wordsFromCues(cues: readonly Cue[]): Word[] {
  return cues.flatMap((c) => spreadWords(c))
}

/** The three files made from a transcript (and one VTT and SRT per translation). */
export function transcriptFiles(t: Transcript): Record<string, string> {
  const files: Record<string, string> = {
    'transcript.vtt': toVtt(t.segments),
    'transcript.srt': toSrt(t.segments),
    'transcript.txt': toText(t.segments),
  }
  for (const [lang, segments] of Object.entries(t.translations ?? {})) {
    files[`transcript-${lang}.vtt`] = toVtt(segments)
    files[`transcript-${lang}.srt`] = toSrt(segments)
  }
  return files
}

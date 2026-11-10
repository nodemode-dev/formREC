/**
 * FormRec Notetaker, built on this computer (Loom's bot, without a cloud): "Send FormRec Notetaker" opens a meeting link
 * in a Playwright-driven Chromium (headless or headed, by setting), joins as the named guest "FormRec Notetaker
 * (recording)" through the product's guest join page (joiners.ts; it never signs in), waits to be admitted, posts the
 * consent message in the chat when the page has one, and records the page: the runner's screencast (src/runner/capture.ts)
 * for the picture and audio.ts for the sound. It leaves when the meeting ends, when it has been alone for a while, at its
 * longest stay, or when the person stops it; then the recording is saved to the library with chapters and a transcript
 * (whisper when installed, else a stub from the chapters), and what was recorded is described in meetings.json.
 * It never opens a microphone or camera. Failures are reported in plain words (MeetingError.message).
 */
import { chmod, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import type { Chapter, Recording } from '../../model/recording.js'
import { newId, type Library } from '../../store/library.js'
import { ffmpegAvailable, Screencast } from '../../runner/capture.js'
import { launchHelp } from '../../runner/browsers.js'
import { writeSidecar } from '../store.js'
import { AUDIO_BINDING, AUDIO_SCRIPT, AudioSink, mux } from './audio.js'
import { adapterFor, afterJoin, join, leave, MeetingError, participants, postChat, productName, stateOf, type JoinState } from './joiners.js'
import { MeetingFileSchema, type MeetingFile } from './meeting-file.js'

export const POLL_MS = 1000
export const VIEWPORT = { width: 1280, height: 720 }

export type RunState = 'joining' | 'waiting' | 'recording' | 'leaving' | 'saved' | 'failed' | 'stopped'

export interface NotetakerOptions {
  library: Library
  url: string
  title: string
  name: string
  headless: boolean
  admitMs: number
  aloneMs: number
  maxMs: number
  /** Posted in the meeting chat once admitted, when the page has one. */
  consentMessage?: string
  meeting?: { id?: string; attendees?: string[]; organizer?: string; start?: string; end?: string }
  signal?: AbortSignal
  onState?: (state: RunState, detail?: string) => void
  /** Inject a browser (tests); it is not closed. */
  browser?: Browser
  now?: () => Date
  pollMs?: number
  /** Run whisper on the saved recording (the caller knows whether it is installed). */
  transcribe?: (id: string) => void
  /** Write a stub transcript from the chapters (when there is no engine). */
  stubTranscript?: (id: string, rec: Recording) => Promise<void>
}

export interface NotetakerResult { recording: Recording; ended: 'meeting-ended' | 'alone' | 'stopped' | 'max-time' | 'page-closed'; chatPosted: boolean }

/** A Chrome-like user agent for this browser build (headless builds say HeadlessChrome, which some pages refuse). */
function userAgent(version: string): string {
  const os = process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64'
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`
}

export function httpsOrLoopback(url: string): URL {
  let u: URL
  try { u = new URL(url) } catch { throw new MeetingError('that is not a meeting link', 'setup') }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new MeetingError('the meeting link must be an https link', 'setup')
  if (u.username || u.password) throw new MeetingError('the meeting link must not contain a user name or password', 'setup')
  return u
}

const wait = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
})

/** Join, record, leave, save. Throws MeetingError (plain words) when it could not join or save. */
export async function runNotetaker(o: NotetakerOptions): Promise<NotetakerResult> {
  const url = httpsOrLoopback(o.url)
  if (!ffmpegAvailable()) throw new MeetingError('the notetaker needs FFmpeg to record: set FORMREC_FFMPEG or put ffmpeg on the PATH', 'setup')
  const adapter = adapterFor(url.toString())
  const poll = o.pollMs ?? POLL_MS
  const now = o.now ?? (() => new Date())
  const createdAt = now()
  const id = newId(o.title, createdAt)
  const dir = await o.library.prepare(id)
  const silent = path.join(dir, 'video-silent.webm')
  const sink = new AudioSink(path.join(dir, 'audio-parts'))
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  let cast: Screencast | undefined
  const state = (s: RunState, d?: string) => { try { o.onState?.(s, d) } catch { /* cosmetic */ } }
  try {
    state('joining', `opening ${productName(adapter)}`)
    browser = o.browser ?? (await chromium.launch({ headless: o.headless, args: ['--autoplay-policy=no-user-gesture-required', '--disable-blink-features=AutomationControlled'] }).catch((e: Error) => { throw new MeetingError(launchHelp(e, !o.headless).message, 'setup') }))
    context = await browser.newContext({ viewport: VIEWPORT, locale: 'en-US', permissions: [], userAgent: userAgent(browser.version()) })
    await context.exposeBinding(AUDIO_BINDING, (_source, msg: unknown) => sink.accept(msg))
    await context.addInitScript(AUDIO_SCRIPT)
    const page = await context.newPage()
    await page.goto(adapter.open(url.toString()), { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch((e: Error) => { throw new MeetingError(`the meeting page did not open: ${e.message.split('\n')[0]}`, 'page') })
    await join(page, adapter, o.name)
    state('waiting', 'asked to join')

    // Wait to be admitted.
    const admitUntil = Date.now() + o.admitMs
    let s: JoinState = 'joining'
    while (Date.now() < admitUntil && !o.signal?.aborted) {
      s = await stateOf(page, adapter)
      if (s === 'in') break
      if (s === 'denied') throw new MeetingError('the host did not let the notetaker in', 'denied')
      if (s === 'ended') throw new MeetingError('the meeting had already ended', 'ended')
      if (s === 'sign-in') throw new MeetingError(`${productName(adapter)} asked the notetaker to sign in, which it never does`, 'sign-in')
      await wait(poll, o.signal)
    }
    if (o.signal?.aborted) throw new MeetingError('the notetaker was stopped before it was let in', 'ended')
    if (s !== 'in') throw new MeetingError(`the host must admit the notetaker: it waited ${Math.round(o.admitMs / 60_000)} minutes in the lobby and was not let in`, 'admit')

    // Inside: record.
    await afterJoin(page, adapter)
    cast = new Screencast({ file: silent, width: VIEWPORT.width, height: VIEWPORT.height })
    await cast.follow(page)
    const t0 = cast.startedAt
    const at = () => Math.max(0, Date.now() - t0)
    const chapters: Chapter[] = [chapter('joined', `Joined as ${o.name}`, `${o.name} joined the meeting.`, 0)]
    state('recording', 'recording the meeting')
    let chatPosted = false
    if (o.consentMessage) {
      chatPosted = await postChat(page, adapter, o.consentMessage)
      chapters.push(chapter('consent', chatPosted ? 'Recording notice posted in the chat' : 'Recording notice could not be posted in the chat', chatPosted ? `The notetaker posted the recording notice in the meeting chat.` : 'The meeting page has no chat the notetaker could use, so the notice was not posted.', at()))
    }
    const ended = await watch(page, adapter, { aloneMs: o.aloneMs, maxMs: o.maxMs, poll, signal: o.signal, onCount: (n) => { if (chapters.length < 60) chapters.push(chapter(`people-${chapters.length}`, `${n} ${n === 1 ? 'person' : 'people'} in the meeting`, `${n} in the meeting.`, at())) } })

    // Leave and save.
    state('leaving', 'leaving the meeting')
    await leave(page, adapter).catch(() => undefined)
    await Promise.all(page.frames().map((f) => f.evaluate(() => (window as unknown as { __formrecAudioStop?: () => Promise<void> }).__formrecAudioStop?.()).catch(() => undefined)))
    const durationMs = at()
    chapters.push(chapter('left', ended === 'meeting-ended' ? 'The meeting ended' : 'The notetaker left', ended === 'alone' ? 'The notetaker was alone and left.' : ended === 'meeting-ended' ? 'The meeting ended.' : 'The notetaker left the meeting.', durationMs))
    await cast.stop()
    cast = undefined
    const parts = await sink.usable()
    const video = path.join(dir, 'video.webm')
    if (parts.length > 0) {
      await mux(silent, parts, video, t0)
      await rm(silent, { force: true })
    } else {
      await rename(silent, video)
    }
    await sink.remove()
    await context.close().catch(() => undefined)
    context = undefined
    await chmod(video, 0o600)
    const closed = closeChapters(chapters, durationMs)
    const rec: Recording = await finish(o, { id, createdAt, durationMs, chapters: closed, hasAudio: parts.length > 0, ended, chatPosted, adapterName: productName(adapter) })
    state('saved', 'saved to the library')
    return { recording: rec, ended, chatPosted }
  } catch (error) {
    await cast?.abort().catch(() => undefined)
    await context?.close().catch(() => undefined)
    await sink.remove().catch(() => undefined)
    await o.library.remove(id).catch(() => undefined)
    if (error instanceof MeetingError) throw error
    throw new MeetingError(`the notetaker stopped: ${(error as Error).message.split('\n')[0]}`, 'page')
  } finally {
    if (browser && !o.browser) await browser.close().catch(() => undefined)
  }
}

function chapter(stepId: string, title: string, say: string, startMs: number): Chapter {
  return { stepId, title, say, startMs, endMs: startMs, code: [] }
}

/** Each chapter runs until the next begins; the last until the end. */
export function closeChapters(chapters: readonly Chapter[], durationMs: number): Chapter[] {
  return chapters.map((c, i) => ({ ...c, endMs: Math.max(c.startMs, chapters[i + 1]?.startMs ?? durationMs) }))
}

/** Watch the meeting until it ends. */
async function watch(page: Page, adapter: ReturnType<typeof adapterFor>, o: { aloneMs: number; maxMs: number; poll: number; signal?: AbortSignal; onCount(n: number): void }): Promise<NotetakerResult['ended']> {
  const started = Date.now()
  let alone: number | undefined
  let lastCount: number | undefined
  for (;;) {
    if (o.signal?.aborted) return 'stopped'
    if (page.isClosed()) return 'page-closed'
    if (Date.now() - started >= o.maxMs) return 'max-time'
    const s = await stateOf(page, adapter)
    if (s === 'ended' || s === 'denied') return 'meeting-ended'
    const n = await participants(page, adapter)
    if (n !== undefined) {
      if (n !== lastCount) { lastCount = n; o.onCount(n) }
      if (n <= 1) { alone ??= Date.now(); if (Date.now() - alone >= o.aloneMs) return 'alone' } else alone = undefined
    }
    await wait(o.poll, o.signal)
  }
}

async function finish(o: NotetakerOptions, r: { id: string; createdAt: Date; durationMs: number; chapters: Chapter[]; hasAudio: boolean; ended: NotetakerResult['ended']; chatPosted: boolean; adapterName: string }): Promise<Recording> {
  const file: MeetingFile = {
    meetings: 1,
    via: 'notetaker',
    title: o.title,
    link: o.url,
    product: r.adapterName,
    notetakerName: o.name,
    meetingId: o.meeting?.id,
    organizer: o.meeting?.organizer,
    attendees: o.meeting?.attendees ?? [],
    startedAt: r.createdAt.toISOString(),
    ended: r.ended,
    consent: { posted: r.chatPosted, message: o.consentMessage },
    hasAudio: r.hasAudio,
  }
  await writeSidecar(o.library, r.id, 'meetings', MeetingFileSchema, file)
  const rec: Recording = {
    formrec: 1, id: r.id, title: o.title, summary: `Recorded by ${o.name} in ${r.adapterName}.`, source: 'person', createdAt: r.createdAt.toISOString(),
    mode: 'screen', video: 'video.webm', tracks: [], pauses: [], durationMs: r.durationMs, viewport: VIEWPORT, chapters: r.chapters,
  }
  if (o.stubTranscript) await o.stubTranscript(r.id, rec)
  const saved = await o.library.save(rec)
  o.transcribe?.(saved.id)
  return saved
}

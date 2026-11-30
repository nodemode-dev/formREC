/**
 * Make a recording without a person: drive a headless browser through a walkthrough of any website (a local app
 * with its codebase, or an ordinary public site with no codebase at all), record the page, and write chapters with
 * their anchors. A walkthrough may sign in (a saved state, headers, basic auth, cookies, typed secrets), emulate a
 * device or page settings, follow new tabs, and pace itself for a viewer. See format-doc.ts for the format.
 */
import { chmod, copyFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type Dialog, type Locator, type Page } from 'playwright'
import { secretNames, type Step, type Walkthrough } from '../model/walkthrough.js'
import type { Chapter, Recording } from '../model/recording.js'
import { resolveAnchors, type CodebaseContext } from '../anchors/resolve.js'
import { allowedRoots, codebaseContext } from '../anchors/codebase.js'
import { atomicWrite, newId, type Library } from '../store/library.js'
import { OVERLAY_SCRIPT, PULSE_SCRIPT } from './overlay.js'
import { redactScript, scrubUrl, typedSecrets, type RedactConfig } from './redact.js'
import { locate, readingMs, resolveUrl } from './locate.js'
import { Masker, readSecretsFile, resolveSecrets, secretsFile } from './secrets.js'
import { contextSetup } from './context.js'
import { ffmpegAvailable, Screencast } from './capture.js'
import { confineUploads, uploadDir } from './uploads.js'
import { launchHelp } from './browsers.js'
import { Snapshotter, type Snapshot } from '../wtdiff/snapshot.js'
import { writeBaseline } from '../wtdiff/baseline.js'
import { pressLabel, typedLabel, type KeyEvent } from '../../shared/keycast-math.js'

export const CURSOR_MS = 600
export const SETTLE_MS = 500
export const TYPING_DELAY_MS = 45
export const ACTION_TIMEOUT_MS = 10_000
export const WAIT_FOR_TIMEOUT_MS = 15_000
export const OVERLAY_TIMEOUT_MS = 2_000
export const RUN_DEADLINE_MS = 15 * 60_000
export const OBSERVE_DEADLINE_MS = 20_000

export interface RecordOptions {
  library: Library
  /** Open a visible window instead of a headless one (needs the full chromium, not only the headless shell). */
  headed?: boolean
  /** Inject a browser (tests); it is not closed. */
  browser?: Browser
  /** Codebases anchors may be read from; default: allowedRoots([]). A walkthrough without a codebase needs none. */
  allowedRoots?: readonly string[]
  /** The whole recording must finish within this; default RUN_DEADLINE_MS. */
  deadlineMs?: number
  now?: () => Date
  /** Called as each step starts (index from 0), for MCP progress notifications. Must not throw. */
  onStep?: (index: number, total: number, step: Step) => void
  /** Aborting stops the recording before the next step and fails it the usual way (the folder is removed). */
  signal?: AbortSignal
  /** Where secrets (FORMREC_SECRET_*) are read from; default process.env. */
  env?: NodeJS.ProcessEnv
  /** The folder upload actions may send files from; default uploadDir(). */
  uploadDir?: string
  /** Force a capture path; default: the walkthrough's capture.quality, else high when FFmpeg is present. */
  quality?: 'standard' | 'high'
  /** Told about choices the runner made (the capture path when FFmpeg is missing). */
  onNote?: (note: string) => void
  /** Keep each step's fingerprint, picture and hash for the freshness check (default true). */
  baseline?: boolean
  /** Cover what looks secret on the page before any frame is captured (default true; see redact.ts). */
  autoRedact?: boolean
  /**
   * Make the recording a new version of one that exists instead of a new recording (wtdiff/versions.ts): `before`
   * keeps the current version aside, `fail` puts it back when this run fails.
   */
  reuse?: ReuseSpec
}

export interface ReuseSpec {
  id: string
  createdAt: string
  updatedAt: string
  version: number
  before(): Promise<void>
  fail(): Promise<void>
}

/** Which capture path a recording uses. */
export function captureQuality(walk: Walkthrough, opts: Pick<RecordOptions, 'quality' | 'env' | 'onNote'>): 'standard' | 'high' {
  const wanted = opts.quality ?? walk.capture?.quality ?? 'high'
  if (wanted === 'high' && !ffmpegAvailable(opts.env)) {
    opts.onNote?.('FFmpeg with VP9 was not found (set FORMREC_FFMPEG or put ffmpeg on the PATH); recorded at standard quality')
    return 'standard'
  }
  return wanted
}

export async function recordWalkthrough(walk: Walkthrough, opts: RecordOptions): Promise<Recording> {
  const createdAt = (opts.now ?? (() => new Date()))()
  const id = opts.reuse?.id ?? newId(walk.title, createdAt)
  // A codebase is optional: an ordinary website has none, and then no root is needed. A codebase that is named must
  // sit inside the allowed roots; refuse it, and any missing secret or saved state, before anything is written.
  const ctx = await codebaseContext(walk.codebase, opts.allowedRoots ?? allowedRoots([]))
  const dataDir = opts.library.dataDir
  const names = secretNames(walk)
  const secrets = resolveSecrets(names, {
    env: opts.env,
    file: names.length > 0 ? await readSecretsFile(secretsFile(dataDir)) : {},
  })
  const masker = new Masker([...secrets.values(), ...(opts.autoRedact === false ? [] : typedSecrets(walk))])
  const setup = await contextSetup(walk, { dataDir, secrets })
  const quality = captureQuality(walk, opts)
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  let cast: Screencast | undefined
  let snapper: Snapshotter | undefined
  try {
    const dir = await opts.library.prepare(id)
    if (opts.reuse) await opts.reuse.before()
    const video = path.join(dir, 'video.webm')
    browser =
      opts.browser ??
      (await chromium.launch({ headless: !opts.headed }).catch((e: Error) => {
        throw launchHelp(e, opts.headed === true)
      }))
    context = await browser.newContext({
      ...setup.options,
      ...(quality === 'standard' ? { recordVideo: { dir: path.join(dir, 'raw'), size: setup.viewport } } : {}),
    })
    await setup.apply(context)
    if (quality === 'high') {
      cast = new Screencast({
        file: video,
        width: Math.round(setup.viewport.width * setup.deviceScaleFactor),
        height: Math.round(setup.viewport.height * setup.deviceScaleFactor),
        fps: walk.capture?.fps,
      })
    }
    const snaps: Snapshot[] = []
    if (opts.baseline !== false) snapper = new Snapshotter(browser)
    const taker = snapper
    const run: Run = {
      observe: taker ? async (p, step) => void snaps.push(await taker.snap(p, step, { overlay: true })) : undefined,
      context,
      walk,
      ctx,
      masker,
      secrets,
      redact: { auto: opts.autoRedact !== false, targets: walk.redact ?? [] },
      cast,
      followNewTabs: setup.followNewTabs,
      uploadDir: opts.uploadDir ?? uploadDir(dataDir, opts.env),
      page: undefined as unknown as Page,
      keys: [],
      dialog: { response: 'dismiss' },
      onStep: opts.onStep,
      signal: opts.signal,
    }
    const play = playAll(run)
    const played = await withDeadline(withAbort(play, opts.signal), opts.deadlineMs ?? RUN_DEADLINE_MS, 'the recording ran past its deadline')
    if (cast) {
      await cast.stop()
      cast = undefined
    }
    await context.close()
    context = undefined
    if (quality === 'standard') {
      if (!played.video) throw new Error('the browser did not record a video')
      await copyFile(await played.video.path(), video)
      await rm(path.join(dir, 'raw'), { recursive: true, force: true })
    }
    await chmod(video, 0o600)
    // The walkthrough holds secret names only; masking it too keeps a value an author pasted by mistake out.
    await atomicWrite(path.join(dir, 'walkthrough.json'), `${JSON.stringify(masker.json(walk), null, 2)}\n`)
    if (taker) await writeBaseline(opts.library, id, walk, snaps, (opts.reuse ? new Date(opts.reuse.updatedAt) : createdAt).toISOString())
    return await opts.library.save({
      formrec: 1,
      id,
      title: masker.text(walk.title),
      summary: masker.text(walk.summary || walk.goal || ''),
      source: 'agent',
      createdAt: opts.reuse?.createdAt ?? createdAt.toISOString(),
      ...(opts.reuse ? { updatedAt: opts.reuse.updatedAt, version: opts.reuse.version } : {}),
      video: 'video.webm',
      durationMs: played.durationMs,
      viewport: setup.viewport,
      codebase: walk.codebase ? { root: ctx.root, commit: ctx.commit, repoUrl: ctx.repoUrl } : undefined,
      chapters: masker.json(played.chapters),
      ...(played.keys.length > 0 ? { keys: played.keys } : {}),
    })
  } catch (error) {
    await cast?.abort().catch(() => undefined)
    await context?.close().catch(() => undefined)
    if (opts.reuse) await opts.reuse.fail().catch(() => undefined)
    else await opts.library.remove(id)
    throw new Error(`recording "${masker.text(walk.title)}" failed: ${masker.text((error as Error).message)}`)
  } finally {
    await snapper?.close()
    if (browser && !opts.browser) await browser.close()
  }
}

/** One run's state: the tab being recorded and how dialogs are answered. */
export interface Run {
  /** Called before a step's caption and action, to keep what the step looked like (wtdiff). Never fails a step. */
  observe?: (page: Page, step: Step) => Promise<void>
  context: BrowserContext
  walk: Walkthrough
  ctx: CodebaseContext
  masker: Masker
  secrets: ReadonlyMap<string, string>
  /** What the page covers by itself and the targets the walkthrough listed (redact.ts). */
  redact: RedactConfig
  cast: Screencast | undefined
  followNewTabs: boolean
  uploadDir: string
  page: Page
  /** Keys pressed so far, on the recording's timeline (keycast): shortcuts, named keys and typed counts only. */
  keys?: KeyEvent[]
  /** When the recording began (Date.now()), set as the steps start; key times are measured from it. */
  t0?: number
  dialog: { response: 'accept' | 'dismiss'; promptText?: string }
  onStep?: RecordOptions['onStep']
  signal?: AbortSignal
}

async function playAll(run: Run) {
  const { context, walk } = run
  run.signal?.throwIfAborted()
  await context.addInitScript(OVERLAY_SCRIPT)
  if (run.redact.auto || run.redact.targets.length > 0) await context.addInitScript(redactScript(run.redact))
  if (run.cast) await context.addInitScript(PULSE_SCRIPT)
  context.on('page', (p) => watchDialogs(run, p))
  const first = await context.newPage()
  await switchTo(run, first)
  const t0 = run.cast?.startedAt ?? Date.now()
  run.t0 = t0
  if (walk.baseUrl && walk.steps[0]?.action?.kind !== 'goto') {
    await run.page.goto(resolveUrl(walk.baseUrl), { waitUntil: 'load' })
  }
  const chapters: Chapter[] = []
  for (const [index, step] of walk.steps.entries()) {
    run.signal?.throwIfAborted()
    try {
      run.onStep?.(index, walk.steps.length, step)
    } catch {
      // progress is cosmetic
    }
    chapters.push(await playStep(run, step, t0))
  }
  await overlay(run.page, 'caption', '')
  await run.page.waitForTimeout(200)
  // Chapters start at 0:00, as Loom's do (R3-40): the page load before the first step belongs to the first chapter.
  if (chapters[0]) chapters[0] = { ...chapters[0], startMs: 0 }
  return { chapters, durationMs: Date.now() - t0, video: first.video(), keys: run.keys ?? [] }
}

/** Note a key for keycast: a label only, at the time it happened. Never the characters of typed text. */
function noteKey(run: Run, label: string): void {
  if (!run.keys || run.t0 === undefined) return
  run.keys.push({ atMs: Math.max(0, Date.now() - run.t0), label })
}

/** Typing into a field or the page: a count of characters, and nothing at all for a secret or an empty value. */
function noteTyped(run: Run, text: string, secret: boolean): void {
  const count = [...text].length
  if (!secret && count > 0) noteKey(run, typedLabel(count))
}

/** Make p the recorded tab. */
export async function switchTo(run: Run, p: Page): Promise<void> {
  run.page = p
  await p.bringToFront().catch(() => undefined)
  if (run.cast) await run.cast.follow(p)
}

/** Answer every browser dialog the way the walkthrough last asked (dismiss by default), and show its text. */
export function watchDialogs(run: Run, p: Page): void {
  p.on('dialog', (dialog: Dialog) => {
    const text = dialog.message()
    if (text) void overlay(p, 'note', run.masker.text(text).slice(0, 300), 2500)
    const answer =
      run.dialog.response === 'accept' ? dialog.accept(run.dialog.promptText) : dialog.dismiss()
    answer.catch(() => undefined)
  })
}

/**
 * After an action, follow a tab or popup it opened. With the high-quality capture the new tab is recorded itself;
 * with Playwright's video (one file per tab) its address opens in the recorded tab instead.
 */
export async function followOpened(run: Run, before: ReadonlySet<Page>): Promise<void> {
  if (!run.followNewTabs) return
  const opened = run.context.pages().filter((p) => !before.has(p))
  const next = opened[opened.length - 1]
  if (!next) return
  await next.waitForLoadState('load', { timeout: ACTION_TIMEOUT_MS }).catch(() => undefined)
  if (run.cast) return switchTo(run, next)
  const url = next.url()
  await next.close().catch(() => undefined)
  if (/^https?:/.test(url)) await run.page.goto(url, { waitUntil: 'load' })
}

/** Reject as soon as signal aborts (the work itself stops at its next check). */
export function withAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('it was cancelled'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener('abort', onAbort!))
}

/** Reject when work has not settled within ms. */
export function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

export type OverlayCall =
  | ['cursor', number, number, number]
  | ['press']
  | ['ring', { x: number; y: number; width: number; height: number } | null]
  | ['caption', string]
  | ['note', string, number]

/**
 * Call the overlay. It is cosmetic and lives in the page's world, where the
 * page could replace it, so calls never return its result, are bounded in
 * time and never fail a step.
 */
export function overlay(page: Page, ...call: OverlayCall): Promise<void> {
  const run = page.evaluate(([name, ...args]) => {
    const api = (window as unknown as { __formrec?: Record<string, (...a: unknown[]) => unknown> }).__formrec
    const fn = api?.[name as string]
    if (typeof fn === 'function') fn(...args)
  }, call as unknown[])
  return withDeadline(run, OVERLAY_TIMEOUT_MS, 'overlay timed out').catch(() => undefined)
}

/** What a step's action touched: the focus element's box in the viewport's CSS pixels, and when the action began. */
interface StepSeen {
  box?: { x: number; y: number; width: number; height: number }
  actionMs?: number
}

export async function playStep(run: Run, step: Step, t0: number): Promise<Chapter> {
  const startMs = Date.now() - t0
  const code = await resolveAnchors(step.code, run.ctx)
  const seen: StepSeen = {}
  const error = await perform(run, step, t0, seen).then(
    () => undefined,
    (e: unknown) => (e as Error).message.split('\n')[0],
  )
  return {
    stepId: step.id,
    title: step.title,
    say: step.say,
    startMs,
    endMs: Date.now() - t0,
    ui: step.ui,
    pageUrl: run.redact.auto ? scrubUrl(run.page.url()) : run.page.url(),
    code,
    ...(error ? { error } : {}),
    ...(step.action ? { action: step.action.kind } : {}),
    ...(seen.actionMs !== undefined ? { actionMs: seen.actionMs } : {}),
    ...(seen.box ? { box: seen.box } : {}),
  }
}

async function perform(run: Run, step: Step, t0: number, seen: StepSeen): Promise<void> {
  const { walk } = run
  const pace = walk.pace ?? {}
  const cursorMs = pace.cursorMs ?? CURSOR_MS
  const action = step.action
  if (action?.kind === 'goto') {
    seen.actionMs = Date.now() - t0
    await run.page.goto(resolveUrl(action.url, walk.baseUrl), { waitUntil: 'load' })
  }
  const page = run.page
  if (run.observe) {
    // The baseline's clipped screenshot makes Chromium draw the clip for a moment: the capture keeps those frames out.
    const look = (): Promise<void> => run.observe!(page, step)
    await withDeadline(run.cast ? run.cast.during(look) : look(), OBSERVE_DEADLINE_MS, 'looking at the step took too long').catch(() => undefined)
  }
  await overlay(page, 'caption', run.masker.text(step.say))
  const focus = step.highlight ?? (action && 'target' in action ? action.target : undefined)
  const box = focus ? await locate(page, focus).boundingBox({ timeout: ACTION_TIMEOUT_MS }) : null
  if (box) {
    seen.box = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }
    await overlay(page, 'cursor', box.x + box.width / 2, box.y + box.height / 2, cursorMs)
    await page.waitForTimeout(cursorMs)
    await overlay(page, 'ring', box)
  }
  await page.waitForTimeout(readingMs(step.say, step.holdMs, pace))
  const before = new Set(run.context.pages())
  try {
    if (action && action.kind !== 'goto') {
      seen.actionMs = Date.now() - t0
      await act(run, action, cursorMs)
    }
  } finally {
    await overlay(run.page, 'ring', null)
    await run.page.waitForTimeout(pace.settleMs ?? SETTLE_MS)
    await followOpened(run, before)
  }
}

/** Move the cursor onto an element (for the second half of a drag). */
async function cursorTo(page: Page, target: Locator, ms: number): Promise<void> {
  const box = await target.boundingBox({ timeout: ACTION_TIMEOUT_MS })
  if (!box) return
  await overlay(page, 'cursor', box.x + box.width / 2, box.y + box.height / 2, ms)
  await overlay(page, 'ring', box)
}

export async function act(run: Run, action: NonNullable<Step['action']>, cursorMs: number): Promise<void> {
  const page = run.page
  const timeout = ACTION_TIMEOUT_MS
  const typing = run.walk.pace?.typingDelayMs ?? TYPING_DELAY_MS
  switch (action.kind) {
    case 'click':
      await overlay(page, 'press')
      return locate(page, action.target).click({ timeout, button: action.button })
    case 'dblclick':
      await overlay(page, 'press')
      return locate(page, action.target).dblclick({ timeout })
    case 'hover':
      return locate(page, action.target).hover({ timeout })
    case 'fill': {
      const field = locate(page, action.target)
      const value = action.secret !== undefined ? secretValue(run, action.secret) : (action.value ?? '')
      if (action.secret !== undefined) {
        // The mask goes over the field before the first key, so the value is dots in the video whatever the field is.
        const masked = field.evaluate((el) => {
          const api = (window as unknown as { __formrec?: { mask?: (e: Element) => void } }).__formrec
          api?.mask?.(el)
        })
        await withDeadline(masked, OVERLAY_TIMEOUT_MS, 'overlay timed out').catch(() => undefined)
      }
      if (action.clear !== false) await field.clear({ timeout })
      noteTyped(run, value, action.secret !== undefined)
      return field.pressSequentially(value, { delay: typing, timeout: Math.max(timeout, value.length * (typing + 20)) })
    }
    case 'type':
      noteTyped(run, action.text, false)
      return page.keyboard.type(action.text, { delay: typing })
    case 'select': {
      const choice = action.values ?? (action.label !== undefined ? { label: action.label } : { value: action.value! })
      await overlay(page, 'press')
      await locate(page, action.target).selectOption(choice, { timeout })
      return
    }
    case 'check':
      await overlay(page, 'press')
      return locate(page, action.target).check({ timeout })
    case 'uncheck':
      await overlay(page, 'press')
      return locate(page, action.target).uncheck({ timeout })
    case 'upload': {
      const files = await confineUploads(action.files, run.uploadDir)
      const target = locate(page, action.target)
      const type = await target.getAttribute('type', { timeout })
      if (type === 'file') return target.setInputFiles(files, { timeout })
      // A button that opens the file chooser.
      await overlay(page, 'press')
      const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout }), target.click({ timeout })])
      return chooser.setFiles(files)
    }
    case 'drag': {
      const from = locate(page, action.target)
      const to = locate(page, action.to)
      await overlay(page, 'press')
      const moving = cursorTo(page, to, cursorMs)
      await from.dragTo(to, { timeout })
      await moving
      return
    }
    case 'press': {
      const pressed = pressLabel(action.key, action.times ?? 1)
      if (pressed.kind === 'key') noteKey(run, pressed.label)
      else noteKey(run, typedLabel(pressed.count))
      for (let i = 0; i < (action.times ?? 1); i += 1) {
        if (action.target) await locate(page, action.target).press(action.key, { timeout })
        else await page.keyboard.press(action.key)
        if (i + 1 < (action.times ?? 1)) await page.waitForTimeout(Math.max(typing * 3, 80))
      }
      return
    }
    case 'scroll':
      if (action.target) return locate(page, action.target).scrollIntoViewIfNeeded({ timeout })
      await page.mouse.wheel(action.by?.x ?? 0, action.by?.y ?? 0)
      return page.waitForTimeout(400)
    case 'wait':
      return page.waitForTimeout(action.ms)
    case 'waitFor': {
      const t = action.timeoutMs ?? WAIT_FOR_TIMEOUT_MS
      if (action.target) await locate(page, action.target).waitFor({ state: action.state ?? 'visible', timeout: t })
      if (action.text) await page.getByText(action.text).first().waitFor({ state: action.state ?? 'visible', timeout: t })
      if (action.url) {
        const part = action.url
        await page.waitForURL((u) => u.href.includes(part), { timeout: t })
      }
      if (action.networkIdle) await page.waitForLoadState('networkidle', { timeout: t })
      return
    }
    case 'dialog':
      run.dialog = { response: action.response, promptText: action.promptText }
      return
    case 'tab':
      return tab(run, action)
    case 'back':
      await page.goBack({ waitUntil: 'load', timeout })
      return
    case 'forward':
      await page.goForward({ waitUntil: 'load', timeout })
      return
    case 'reload':
      await page.reload({ waitUntil: 'load', timeout })
      return
    case 'goto':
      return
  }
}

function secretValue(run: Run, name: string): string {
  // resolveSecrets checked every name before the browser started; this is the lookup.
  const value = run.secrets.get(name)
  if (value === undefined) throw new Error(`secret ${name} was not resolved`)
  return value
}

async function tab(run: Run, action: Extract<NonNullable<Step['action']>, { kind: 'tab' }>): Promise<void> {
  const pages = run.context.pages()
  const current = run.page
  let next: Page | undefined
  if (action.url) next = pages.find((p) => p !== current && p.url().includes(action.url!))
  else if (action.to === 'newest') next = pages[pages.length - 1]
  else if (action.to === 'first') next = pages[0]
  else if (action.to === 'previous' || action.close) next = pages[pages.indexOf(current) - 1] ?? pages.find((p) => p !== current)
  if (action.close) {
    if (!next || next === current) throw new Error('there is no other tab to go back to')
    await current.close()
  }
  if (!next) throw new Error('no tab matches')
  if (next !== run.page) await switchTo(run, next)
}

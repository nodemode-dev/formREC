/**
 * Make a recording without a person: drive a headless browser through a
 * walkthrough, record the page, and write chapters with their anchors.
 */
import { chmod, copyFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import type { Step, Walkthrough } from '../model/walkthrough.js'
import type { Chapter, Recording } from '../model/recording.js'
import { resolveAnchors, type CodebaseContext } from '../anchors/resolve.js'
import { allowedRoots, codebaseContext } from '../anchors/codebase.js'
import { atomicWrite, newId, type Library } from '../store/library.js'
import { OVERLAY_SCRIPT } from './overlay.js'
import { locate, readingMs, resolveUrl } from './locate.js'

export const CURSOR_MS = 600
export const SETTLE_MS = 500
export const ACTION_TIMEOUT_MS = 10_000
export const OVERLAY_TIMEOUT_MS = 2_000
export const RUN_DEADLINE_MS = 15 * 60_000

export interface RecordOptions {
  library: Library
  /** Open a visible window instead of a headless one. */
  headed?: boolean
  /** Inject a browser (tests); it is not closed. */
  browser?: Browser
  /** Codebases anchors may be read from; default: allowedRoots([]). */
  allowedRoots?: readonly string[]
  /** The whole recording must finish within this; default RUN_DEADLINE_MS. */
  deadlineMs?: number
  now?: () => Date
  /** Called as each step starts (index from 0), for MCP progress notifications. Must not throw. */
  onStep?: (index: number, total: number, step: Step) => void
  /** Aborting stops the recording before the next step and fails it the usual way (the folder is removed). */
  signal?: AbortSignal
}

export async function recordWalkthrough(walk: Walkthrough, opts: RecordOptions): Promise<Recording> {
  const createdAt = (opts.now ?? (() => new Date()))()
  const id = newId(walk.title, createdAt)
  // Refuse a codebase outside the allowed roots before anything is written.
  const ctx = await codebaseContext(walk.codebase, opts.allowedRoots ?? allowedRoots([]))
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  try {
    const dir = await opts.library.prepare(id)
    browser = opts.browser ?? (await chromium.launch({ headless: !opts.headed }))
    context = await browser.newContext({
      viewport: walk.viewport,
      // The overlay is a style element in a shadow root; a strict page CSP
      // would leave it unstyled. The page's own scripts are unaffected.
      bypassCSP: true,
      recordVideo: { dir: path.join(dir, 'raw'), size: walk.viewport },
    })
    const play = playAll(context, walk, ctx, opts)
    const played = await withDeadline(withAbort(play, opts.signal), opts.deadlineMs ?? RUN_DEADLINE_MS, 'the recording ran past its deadline')
    await context.close()
    context = undefined
    if (!played.video) throw new Error('the browser did not record a video')
    await copyFile(await played.video.path(), path.join(dir, 'video.webm'))
    await chmod(path.join(dir, 'video.webm'), 0o600)
    await rm(path.join(dir, 'raw'), { recursive: true, force: true })
    await atomicWrite(path.join(dir, 'walkthrough.json'), `${JSON.stringify(walk, null, 2)}\n`)
    return await opts.library.save({
      formrec: 1,
      id,
      title: walk.title,
      summary: walk.summary,
      source: 'agent',
      createdAt: createdAt.toISOString(),
      video: 'video.webm',
      durationMs: played.durationMs,
      viewport: walk.viewport,
      codebase: walk.codebase ? { root: ctx.root, commit: ctx.commit, repoUrl: ctx.repoUrl } : undefined,
      chapters: played.chapters,
    })
  } catch (error) {
    await context?.close().catch(() => undefined)
    await opts.library.remove(id)
    throw new Error(`recording "${walk.title}" failed: ${(error as Error).message}`)
  } finally {
    if (browser && !opts.browser) await browser.close()
  }
}

async function playAll(context: BrowserContext, walk: Walkthrough, ctx: CodebaseContext, opts: Pick<RecordOptions, 'onStep' | 'signal'> = {}) {
  opts.signal?.throwIfAborted()
  await context.addInitScript(OVERLAY_SCRIPT)
  const page = await context.newPage()
  const t0 = Date.now()
  if (walk.baseUrl && walk.steps[0]?.action?.kind !== 'goto') {
    await page.goto(resolveUrl(walk.baseUrl), { waitUntil: 'load' })
  }
  const chapters: Chapter[] = []
  for (const [index, step] of walk.steps.entries()) {
    opts.signal?.throwIfAborted()
    try {
      opts.onStep?.(index, walk.steps.length, step)
    } catch {
      // progress is cosmetic
    }
    chapters.push(await playStep(page, step, walk, ctx, t0))
  }
  await overlay(page, 'caption', '')
  return { chapters, durationMs: Date.now() - t0, video: page.video() }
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

type OverlayCall =
  | ['cursor', number, number, number]
  | ['press']
  | ['ring', { x: number; y: number; width: number; height: number } | null]
  | ['caption', string]

/**
 * Call the overlay. It is cosmetic and lives in the page's world, where the
 * page could replace it, so calls never return its result, are bounded in
 * time and never fail a step.
 */
function overlay(page: Page, ...call: OverlayCall): Promise<void> {
  const run = page.evaluate(([name, ...args]) => {
    const api = (window as unknown as { __formrec?: Record<string, (...a: unknown[]) => unknown> }).__formrec
    const fn = api?.[name as string]
    if (typeof fn === 'function') fn(...args)
  }, call as unknown[])
  return withDeadline(run, OVERLAY_TIMEOUT_MS, 'overlay timed out').catch(() => undefined)
}

async function playStep(page: Page, step: Step, walk: Walkthrough, ctx: CodebaseContext, t0: number): Promise<Chapter> {
  const startMs = Date.now() - t0
  const code = await resolveAnchors(step.code, ctx)
  const error = await perform(page, step, walk).then(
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
    pageUrl: page.url(),
    code,
    ...(error ? { error } : {}),
  }
}

async function perform(page: Page, step: Step, walk: Walkthrough): Promise<void> {
  const action = step.action
  if (action?.kind === 'goto') {
    await page.goto(resolveUrl(action.url, walk.baseUrl), { waitUntil: 'load' })
  }
  await overlay(page, 'caption', step.say)
  const focus = step.highlight ?? (action && 'target' in action ? action.target : undefined)
  const box = focus ? await locate(page, focus).boundingBox({ timeout: ACTION_TIMEOUT_MS }) : null
  if (box) {
    await overlay(page, 'cursor', box.x + box.width / 2, box.y + box.height / 2, CURSOR_MS)
    await page.waitForTimeout(CURSOR_MS)
    await overlay(page, 'ring', box)
  }
  await page.waitForTimeout(readingMs(step.say, step.holdMs))
  if (action && action.kind !== 'goto') await act(page, action)
  await overlay(page, 'ring', null)
  await page.waitForTimeout(SETTLE_MS)
}

async function act(page: Page, action: NonNullable<Step['action']>): Promise<void> {
  const timeout = ACTION_TIMEOUT_MS
  switch (action.kind) {
    case 'click':
      await overlay(page, 'press')
      return locate(page, action.target).click({ timeout })
    case 'hover':
      return locate(page, action.target).hover({ timeout })
    case 'fill':
      return locate(page, action.target).pressSequentially(action.value, { delay: 45, timeout })
    case 'press':
      return action.target ? locate(page, action.target).press(action.key, { timeout }) : page.keyboard.press(action.key)
    case 'scroll':
      return locate(page, action.target).scrollIntoViewIfNeeded({ timeout })
    case 'wait':
      return page.waitForTimeout(action.ms)
    case 'goto':
      return
  }
}

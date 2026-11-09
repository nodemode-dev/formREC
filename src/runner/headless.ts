/**
 * Make a froom without a person: drive a headless browser through a
 * walkthrough, record the page, and write chapters with their anchors.
 */
import { copyFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import type { Step, Walkthrough } from '../model/walkthrough.js'
import type { Chapter, Froom } from '../model/froom.js'
import { resolveAnchors, type CodebaseContext } from '../anchors/resolve.js'
import { headCommit } from '../anchors/git.js'
import { atomicWrite, newId, type Library } from '../store/library.js'
import { OVERLAY_SCRIPT } from './overlay.js'
import { locate, readingMs, resolveUrl } from './locate.js'

export const CURSOR_MS = 600
export const SETTLE_MS = 500
export const ACTION_TIMEOUT_MS = 10_000

export interface RecordOptions {
  library: Library
  /** Open a visible window instead of a headless one. */
  headed?: boolean
  /** Inject a browser (tests); it is not closed. */
  browser?: Browser
  now?: () => Date
}

export async function recordWalkthrough(walk: Walkthrough, opts: RecordOptions): Promise<Froom> {
  const createdAt = (opts.now ?? (() => new Date()))()
  const id = newId(walk.title, createdAt)
  const dir = await opts.library.prepare(id)
  const rawDir = path.join(dir, 'raw')
  const ctx = await codebaseContext(walk)
  const browser = opts.browser ?? (await chromium.launch({ headless: !opts.headed }))
  try {
    const context = await browser.newContext({
      viewport: walk.viewport,
      recordVideo: { dir: rawDir, size: walk.viewport },
    })
    await context.addInitScript(OVERLAY_SCRIPT)
    const page = await context.newPage()
    const t0 = Date.now()
    if (walk.baseUrl && walk.steps[0]?.action?.kind !== 'goto') {
      await page.goto(resolveUrl(walk.baseUrl), { waitUntil: 'load' })
    }
    const chapters: Chapter[] = []
    for (const step of walk.steps) {
      chapters.push(await playStep(page, step, walk, ctx, t0))
    }
    await page.evaluate(() => (window as unknown as FroomWindow).__froom?.caption(''))
    const durationMs = Date.now() - t0
    const video = page.video()
    await context.close()
    if (!video) throw new Error('the browser did not record a video')
    await copyFile(await video.path(), path.join(dir, 'video.webm'))
    await rm(rawDir, { recursive: true, force: true })
    await atomicWrite(path.join(dir, 'walkthrough.json'), `${JSON.stringify(walk, null, 2)}\n`)
    return await opts.library.save({
      froom: 1,
      id,
      title: walk.title,
      summary: walk.summary,
      source: 'agent',
      createdAt: createdAt.toISOString(),
      video: 'video.webm',
      durationMs,
      viewport: walk.viewport,
      codebase: walk.codebase ? { root: ctx.root, commit: ctx.commit, repoUrl: ctx.repoUrl } : undefined,
      chapters,
    })
  } catch (error) {
    await opts.library.remove(id)
    throw new Error(`recording "${walk.title}" failed: ${(error as Error).message}`)
  } finally {
    if (!opts.browser) await browser.close()
  }
}

interface FroomWindow {
  __froom?: {
    cursor(x: number, y: number, ms: number): void
    press(): void
    ring(r: { x: number; y: number; width: number; height: number } | null): void
    caption(text: string): void
  }
}

async function codebaseContext(walk: Walkthrough): Promise<CodebaseContext> {
  if (!walk.codebase) return {}
  const root = path.resolve(walk.codebase.root)
  return { root, commit: await headCommit(root), repoUrl: walk.codebase.repoUrl }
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
  await setCaption(page, step.say)
  const focus = step.highlight ?? (action && 'target' in action ? action.target : undefined)
  const box = focus ? await locate(page, focus).boundingBox({ timeout: ACTION_TIMEOUT_MS }) : null
  if (box) {
    await moveCursor(page, box.x + box.width / 2, box.y + box.height / 2)
    await ring(page, box)
  }
  await page.waitForTimeout(readingMs(step.say, step.holdMs))
  if (action && action.kind !== 'goto') await act(page, action)
  await ring(page, null)
  await page.waitForTimeout(SETTLE_MS)
}

async function act(page: Page, action: NonNullable<Step['action']>): Promise<void> {
  const timeout = ACTION_TIMEOUT_MS
  switch (action.kind) {
    case 'click':
      await page.evaluate(() => (window as unknown as FroomWindow).__froom?.press())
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

function setCaption(page: Page, text: string): Promise<void> {
  return page.evaluate((t) => (window as unknown as FroomWindow).__froom?.caption(t), text)
}

async function moveCursor(page: Page, x: number, y: number): Promise<void> {
  await page.evaluate(([cx, cy, ms]) => (window as unknown as FroomWindow).__froom?.cursor(cx!, cy!, ms!), [x, y, CURSOR_MS])
  await page.waitForTimeout(CURSOR_MS)
}

function ring(page: Page, box: { x: number; y: number; width: number; height: number } | null): Promise<void> {
  return page.evaluate((b) => (window as unknown as FroomWindow).__froom?.ring(b), box)
}

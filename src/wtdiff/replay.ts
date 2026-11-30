/**
 * Play a walkthrough fast and silently (wtdiff): no video, no overlay, no reading time, no cursor, no typing delay.
 * It is how the freshness check looks at every step (replayWalkthrough), and how a re-record gets the page into the
 * state a step starts from without recording the steps before it (fastStep).
 *
 * The same sign-in, device and secrets as a recording (the walkthrough's own settings); the same actions
 * (headless.ts act). Every step's snapshot is taken before its action, as at record time.
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { secretNames, type Step, type Walkthrough } from '../model/walkthrough.js'
import { contextSetup } from '../runner/context.js'
import { launchHelp } from '../runner/browsers.js'
import { resolveUrl } from '../runner/locate.js'
import { Masker, readSecretsFile, resolveSecrets, secretsFile } from '../runner/secrets.js'
import { uploadDir } from '../runner/uploads.js'
import { OVERLAY_SCRIPT, PULSE_SCRIPT } from '../runner/overlay.js'
import { redactScript, type RedactConfig } from '../runner/redact.js'
import { act, followOpened, switchTo, watchDialogs, withAbort, withDeadline, type Run } from '../runner/headless.js'
import type { Screencast } from '../runner/capture.js'
import { Snapshotter, type Ignore, type Snapshot } from './snapshot.js'

export const REPLAY_DEADLINE_MS = 10 * 60_000
export const SETTLE_MS = 150
export const WAIT_CAP_MS = 250

export interface ReplayOptions {
  dataDir: string
  /** Inject a browser (tests); it is not closed. */
  browser?: Browser
  env?: NodeJS.ProcessEnv
  uploadDir?: string
  deadlineMs?: number
  signal?: AbortSignal
  /** Called as each step starts. Must not throw. */
  onStep?: (index: number, total: number, step: Step) => void
  /** Places to leave out of a step's picture, from the baseline. */
  ignoreFor?: (stepId: string) => readonly Ignore[]
  /** Only these steps are looked at; the others are played to keep the page in state. Default: all. */
  look?: ReadonlySet<string>
}

export interface OpenRun {
  run: Run
  browser: Browser
  context: BrowserContext
  masker: Masker
  viewport: { width: number; height: number }
  deviceScaleFactor: number
  close(): Promise<void>
}

/** A run with a browser, a context and its first tab; the walkthrough's base address opened unless a goto starts it. */
export async function openRun(walk: Walkthrough, opts: Pick<ReplayOptions, 'dataDir' | 'browser' | 'env' | 'uploadDir'> & { overlay?: boolean }): Promise<OpenRun> {
  const names = secretNames(walk)
  const secrets = resolveSecrets(names, { env: opts.env, file: names.length > 0 ? await readSecretsFile(secretsFile(opts.dataDir)) : {} })
  const masker = new Masker(secrets.values())
  const redact: RedactConfig = { auto: true, targets: walk.redact ?? [] }
  const setup = await contextSetup(walk, { dataDir: opts.dataDir, secrets })
  const browser = opts.browser ?? (await chromium.launch().catch((e: Error) => { throw launchHelp(e, false) }))
  const context = await browser.newContext(setup.options)
  const close = async (): Promise<void> => {
    await context.close().catch(() => undefined)
    if (!opts.browser) await browser.close().catch(() => undefined)
  }
  try {
    await setup.apply(context)
    // A check loads no overlay: with no video there is nothing to draw it for. A re-record loads it for its segments.
    if (opts.overlay) {
      await context.addInitScript(OVERLAY_SCRIPT)
      await context.addInitScript(PULSE_SCRIPT)
      if (redact.auto || redact.targets.length > 0) await context.addInitScript(redactScript(redact))
    }
    const run: Run = {
      context,
      walk: { ...walk, pace: { ...walk.pace, typingDelayMs: 0, cursorMs: 0, settleMs: 0 } },
      ctx: {},
      masker,
      secrets,
      redact,
      // A stand-in so a tab an action opens is followed the way a high-quality recording follows it.
      cast: { follow: async () => undefined, during: <T>(work: () => Promise<T>) => work() } as unknown as Screencast,
      followNewTabs: setup.followNewTabs,
      uploadDir: opts.uploadDir ?? uploadDir(opts.dataDir, opts.env),
      page: undefined as unknown as Page,
      dialog: { response: 'dismiss' },
    }
    context.on('page', (p) => watchDialogs(run, p))
    await switchTo(run, await context.newPage())
    if (walk.baseUrl && walk.steps[0]?.action?.kind !== 'goto') await run.page.goto(resolveUrl(walk.baseUrl), { waitUntil: 'load' })
    return { run, browser, context, masker, viewport: setup.viewport, deviceScaleFactor: setup.deviceScaleFactor, close }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * Play one step fast. With a snapshotter the step is looked at first (before its action). Returns the snapshot, with
 * the step's failure in `error` when its goto or action failed.
 */
export async function fastStep(run: Run, step: Step, snapper?: Snapshotter, ignore: readonly Ignore[] = []): Promise<Snapshot | undefined> {
  const action = step.action
  let error: string | undefined
  const fail = (e: unknown): void => { error = (e as Error).message.split('\n')[0] }
  if (action?.kind === 'goto') await run.page.goto(resolveUrl(action.url, run.walk.baseUrl), { waitUntil: 'load' }).catch(fail)
  const snap = snapper ? await snapper.snap(run.page, step, { ignore }) : undefined
  // A target that is not there fails its action after the action's own 10 s wait; the snapshot already said so.
  const gone = snap !== undefined && !snap.found && action?.kind !== 'waitFor'
  if (!error && !gone && action && action.kind !== 'goto') {
    const before = new Set(run.context.pages())
    try {
      if (action.kind === 'wait') await run.page.waitForTimeout(Math.min(action.ms, WAIT_CAP_MS))
      else await act(run, action, 0)
    } catch (e) {
      fail(e)
    }
    await run.page.waitForTimeout(SETTLE_MS)
    await followOpened(run, before).catch(() => undefined)
  }
  if (snap && error) snap.error = error
  return snap
}

/** Play every step of the walkthrough and snapshot the ones asked for (all by default). */
export async function replayWalkthrough(walk: Walkthrough, opts: ReplayOptions): Promise<Snapshot[]> {
  opts.signal?.throwIfAborted()
  const open = await openRun(walk, opts)
  const snapper = new Snapshotter(open.browser)
  try {
    const work = (async (): Promise<Snapshot[]> => {
      const out: Snapshot[] = []
      for (const [index, step] of walk.steps.entries()) {
        opts.signal?.throwIfAborted()
        try {
          opts.onStep?.(index, walk.steps.length, step)
        } catch {
          // progress is cosmetic
        }
        const look = opts.look === undefined || opts.look.has(step.id)
        const snap = await fastStep(open.run, step, look ? snapper : undefined, opts.ignoreFor?.(step.id))
        if (snap) out.push(snap)
      }
      return out
    })()
    return await withDeadline(withAbort(work, opts.signal), opts.deadlineMs ?? REPLAY_DEADLINE_MS, 'the check ran past its deadline')
  } finally {
    await snapper.close()
    await open.close()
  }
}

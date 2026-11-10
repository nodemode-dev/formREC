/**
 * Keeps the tunnel's child process (cloudflared, tailscale, ngrok or the person's command) running: starts it, reads
 * its log lines for the public URL, writes <data>/tunnel/state.json while it runs, restarts it with backoff when it
 * exits without being asked, and kills it on stop and when this process exits (no orphans). A child that cannot start
 * at all (not installed) is an error, not a loop; one that keeps dying young is given up on after MAX_YOUNG tries.
 * A quick tunnel's URL changes with every start, so the URL is cleared on exit and set again from the new log.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { alive, readState, removeState, removeStateSync, writeState } from './store.js'
import { registered, urlFromLine, type Plan, type Settings } from './model.js'

const run = promisify(execFile)

export type TunnelState = 'off' | 'starting' | 'running' | 'restarting' | 'error'

export interface SupervisorStatus {
  state: TunnelState
  url?: string
  pid?: number
  startedAt?: string
  restarts: number
  error?: string
  /** The last log lines of the child (secrets removed). */
  recent: string[]
}

export interface Backoff {
  baseMs: number
  maxMs: number
  /** A child that ran this long counts as healthy: the failure count starts again. */
  stableMs: number
}

export const DEFAULT_BACKOFF: Backoff = { baseMs: 1000, maxMs: 60_000, stableMs: 60_000 }
const MAX_YOUNG = 8
const KILL_GRACE_MS = 3000
const RECENT = 20

export interface SupervisorOptions {
  dataDir: string
  /** What to run now (read again at every start, so a changed setting or a newly installed cloudflared counts). */
  plan(): Promise<{ plan: Plan; settings: Settings }>
  onChange?(status: SupervisorStatus): void
  backoff?: Backoff
  now?: () => number
}

const live = new Set<Supervisor>()
let hooked = false

/** The last resort when this process exits: kill the children and remove their state files, synchronously. */
function hookExit(): void {
  if (hooked) return
  hooked = true
  process.on('exit', () => {
    for (const s of live) s.killNow()
  })
}

export class Supervisor {
  private child: ChildProcess | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private wanted = false
  private young = 0
  private current: SupervisorStatus = { state: 'off', restarts: 0, recent: [] }
  private waiters: ((s: SupervisorStatus) => void)[] = []
  private readonly backoff: Backoff
  private readonly now: () => number

  constructor(private readonly o: SupervisorOptions) {
    this.backoff = o.backoff ?? DEFAULT_BACKOFF
    this.now = o.now ?? Date.now
    hookExit()
  }

  status(): SupervisorStatus {
    return { ...this.current, recent: [...this.current.recent] }
  }

  /** Starts the child (once); returns when it was launched, not when its URL is known: see waitFor. */
  async start(): Promise<SupervisorStatus> {
    if (this.wanted) return this.status()
    this.wanted = true
    this.young = 0
    this.current = { state: 'starting', restarts: 0, recent: [] }
    live.add(this)
    await this.launch()
    return this.status()
  }

  async stop(): Promise<void> {
    this.wanted = false
    clearTimeout(this.timer)
    this.timer = undefined
    const child = this.child
    this.child = undefined
    if (child && child.exitCode === null && child.signalCode === null) await terminate(child)
    live.delete(this)
    await removeState(this.o.dataDir)
    this.set({ state: 'off', url: undefined, pid: undefined, startedAt: undefined, error: undefined, restarts: 0 })
  }

  /** Resolves when the status satisfies `done` (or after ms, with the status then). */
  waitFor(done: (s: SupervisorStatus) => boolean, ms: number): Promise<SupervisorStatus> {
    if (done(this.current)) return Promise.resolve(this.status())
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(), ms)
      const finish = (): void => {
        clearTimeout(timer)
        this.waiters = this.waiters.filter((w) => w !== check)
        resolve(this.status())
      }
      const check = (s: SupervisorStatus): void => { if (done(s)) finish() }
      this.waiters.push(check)
    })
  }

  /** Synchronous kill for the exit hook. */
  killNow(): void {
    const pid = this.child?.pid
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
    removeStateSync(this.o.dataDir)
  }

  private set(patch: Partial<SupervisorStatus>): void {
    this.current = { ...this.current, ...patch }
    this.o.onChange?.(this.status())
    for (const w of [...this.waiters]) w(this.current)
  }

  private note(line: string, plan: Plan): void {
    let text = line.slice(0, 500)
    for (const secret of Object.values(plan.env)) if (secret) text = text.split(secret).join('[secret]')
    this.current.recent = [...this.current.recent, text].slice(-RECENT)
  }

  private async launch(): Promise<void> {
    let planned: { plan: Plan; settings: Settings }
    try {
      planned = await this.o.plan()
    } catch (error) {
      this.wanted = false
      live.delete(this)
      this.set({ state: 'error', error: (error as Error).message })
      return
    }
    const { plan, settings } = planned
    await reapStale(this.o.dataDir, plan.command)
    const started = this.now()
    let child: ChildProcess
    try {
      child = spawn(plan.command, plan.args, { env: { ...process.env, ...plan.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      this.wanted = false
      live.delete(this)
      this.set({ state: 'error', error: (error as Error).message })
      return
    }
    this.child = child
    let url: string | undefined
    let spawned = false
    const sawUrl = (found: string): void => {
      if (url === found || this.child !== child) return
      url = found
      const startedAt = new Date(started).toISOString()
      void writeState(this.o.dataDir, { url: found, provider: settings.provider, pid: child.pid!, startedAt })
        .then(() => {
          if (this.child === child) this.set({ url: found, pid: child.pid, startedAt, state: settings.provider === 'named' ? this.current.state : 'running', error: undefined })
          else return removeState(this.o.dataDir)
          return undefined
        })
        .catch(() => undefined)
    }
    const read = (stream: NodeJS.ReadableStream | null): void => {
      let rest = ''
      stream?.setEncoding('utf8')
      stream?.on('data', (chunk: string) => {
        rest += chunk
        const lines = rest.split(/\r?\n/)
        rest = (lines.pop() ?? '').slice(-4000)
        for (const line of lines) {
          this.note(line, plan)
          const found = urlFromLine(settings, line)
          if (found && !url) sawUrl(found)
          if (settings.provider === 'named' && registered(line)) this.set({ state: 'running' })
        }
      })
    }
    read(child.stdout)
    read(child.stderr)
    child.once('spawn', () => {
      spawned = true
      // A named tunnel's host name is the person's own: known before the child says anything.
      if (plan.url) sawUrl(plan.url)
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (this.child !== child) return
      this.child = undefined
      if (!spawned) {
        // Not installed or not allowed to run: retrying cannot help.
        this.wanted = false
        live.delete(this)
        void removeState(this.o.dataDir)
        const name = path.basename(plan.command)
        this.set({ state: 'error', url: undefined, pid: undefined, error: error.code === 'ENOENT' ? `${name} was not found; install it or fix the command` : `${name} could not start: ${error.message}` })
      }
    })
    child.once('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = undefined
      void this.exited(code, signal, this.now() - started)
    })
  }

  private async exited(code: number | null, signal: NodeJS.Signals | null, livedMs: number): Promise<void> {
    await removeState(this.o.dataDir)
    if (!this.wanted) return
    if (livedMs >= this.backoff.stableMs) this.young = 0
    this.young += 1
    const why = signal ? `stopped by ${signal}` : `exited with code ${code}`
    if (this.young > MAX_YOUNG) {
      this.wanted = false
      live.delete(this)
      this.set({ state: 'error', url: undefined, pid: undefined, error: `it keeps stopping (${why}); see the log lines below` })
      return
    }
    const delay = Math.min(this.backoff.maxMs, this.backoff.baseMs * 2 ** (this.young - 1))
    this.set({ state: 'restarting', url: undefined, pid: undefined, error: `${why}; starting again in ${Math.ceil(delay / 1000)}s`, restarts: this.current.restarts + 1 })
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.wanted) void this.launch()
    }, delay)
  }
}

async function terminate(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve) => {
    const kill = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, KILL_GRACE_MS)
    child.once('exit', () => { clearTimeout(kill); resolve() })
    try {
      child.kill('SIGTERM')
    } catch {
      clearTimeout(kill)
      resolve()
    }
  })
}

/** A tunnel child left running by a previous app that was killed hard: stop it before starting another. */
async function reapStale(dataDir: string, command: string): Promise<void> {
  const state = await readState(dataDir)
  if (!state) return
  if (state.pid !== process.pid && alive(state.pid) && (await looksLike(state.pid, command))) {
    try {
      process.kill(state.pid, 'SIGTERM')
    } catch {
      // gone meanwhile
    }
    for (let i = 0; i < 20 && alive(state.pid); i += 1) await new Promise((r) => setTimeout(r, 100))
    if (alive(state.pid)) {
      try { process.kill(state.pid, 'SIGKILL') } catch { /* gone */ }
    }
  }
  await removeState(dataDir)
}

/** Whether the process with this id was started from this command (posix `ps`); never true where it cannot tell. */
async function looksLike(pid: number, command: string): Promise<boolean> {
  if (process.platform === 'win32') return false
  try {
    const { stdout } = await run('ps', ['-p', String(pid), '-o', 'args='], { timeout: 3000 })
    return stdout.includes(path.basename(command))
  } catch {
    return false
  }
}

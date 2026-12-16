import { randomBytes } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import os from 'node:os'
import { ptyModule, type PtyChild } from './pty.js'

export const SCROLLBACK = 256 * 1024
export const MIN_COLS = 10
export const MIN_ROWS = 4
export const MAX_COLS = 500
export const MAX_ROWS = 200
export const MAX_SESSIONS = 16

export type TermKind = 'shell' | 'claude' | 'codex' | 'cursor' | 'antigravity' | 'grok' | 'opencode' | 'ollama'

export interface TermRecord { id: string; title: string; cwd: string; alive: boolean; kind: TermKind; tip: string }

export interface Listener {
  data(text: string): void
  exit(): void
}

export interface Launch { command: string; args: string[] | string }

export class NoPty extends Error {}
export class TooMany extends Error {}

export const clampCols = (n: unknown): number => Math.min(MAX_COLS, Math.max(MIN_COLS, Math.round(Number(n) || 100)))
export const clampRows = (n: unknown): number => Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.round(Number(n) || 30)))

export class Session {
  readonly id = randomBytes(9).toString('base64url')
  readonly listeners = new Set<Listener>()
  readonly onClose: Array<() => void> = []
  alive = false
  cols: number
  rows: number
  private child: PtyChild | null = null
  private chunks: string[] = []
  private size = 0
  private gen = 0

  constructor(readonly kind: TermKind, readonly title: string, readonly cwd: string, readonly launch: Launch, readonly env: Record<string, string>, cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
  }

  describe(): TermRecord {
    return { id: this.id, title: this.title, cwd: this.cwd, alive: this.alive, kind: this.kind, tip: this.cwd }
  }

  scrollback(): string {
    return this.chunks.join('')
  }

  start(): void {
    const pty = ptyModule().module
    if (!pty) throw new NoPty(ptyModule().reason ?? 'Terminals need a later version of FormREC on this computer.')
    const gen = ++this.gen
    const where = existsSync(this.cwd) && statSync(this.cwd).isDirectory() ? this.cwd : os.homedir()
    const child = pty.spawn(this.launch.command, this.launch.args, { name: 'xterm-256color', cols: this.cols, rows: this.rows, cwd: where, env: this.env })
    this.child = child
    this.alive = true
    child.onData((text) => {
      if (gen !== this.gen) return
      this.keep(text)
      for (const l of this.listeners) l.data(text)
    })
    child.onExit(() => {
      if (gen !== this.gen) return
      this.alive = false
      this.child = null
      for (const l of this.listeners) l.exit()
    })
  }

  restart(): void {
    this.stop()
    this.chunks = []
    this.size = 0
    for (const l of this.listeners) l.data('\x1bc')
    this.start()
  }

  write(data: string): void {
    if (this.alive) this.child?.write(data)
  }

  /** Shows text in the tab as if the program had printed it (an Install tab's command line, above its output). */
  show(text: string): void {
    this.keep(text)
    for (const l of this.listeners) l.data(text)
  }

  resize(cols: number, rows: number): void {
    this.cols = clampCols(cols)
    this.rows = clampRows(rows)
    if (!this.alive) return
    try {
      this.child?.resize(this.cols, this.rows)
    } catch {
      return
    }
  }

  stop(): void {
    this.gen += 1
    const child = this.child
    this.child = null
    this.alive = false
    if (!child) return
    try {
      child.kill()
    } catch {
      return
    }
  }

  private keep(text: string): void {
    this.chunks.push(text)
    this.size += text.length
    while (this.size > SCROLLBACK && this.chunks.length > 1) this.size -= this.chunks.shift()!.length
  }
}

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'

/**
 * Types text into a tab once its program is ready for it: when its output has been still for 1.5 s, as a bracketed
 * paste followed by Enter, so a line cmd.exe would refuse as an argument reaches the program whole. Gives up when the
 * program ends or after limitMs.
 */
export function typeWhenReady(session: Session, text: string, limitMs = 45_000): void {
  const body = text.split(PASTE_END).join('')
  const started = Date.now()
  let seen = ''
  let still = 0
  const timer = setInterval(() => {
    if (!session.alive || Date.now() - started > limitMs) { clearInterval(timer); return }
    const now = session.scrollback().slice(-2000)
    still = now && now === seen ? still + 300 : 0
    seen = now
    if (still < 1500) return
    clearInterval(timer)
    session.write(`${PASTE_START}${body}${PASTE_END}\r`)
  }, 300)
  timer.unref()
}

export class Terminals {
  private readonly sessions = new Map<string, Session>()

  list(): TermRecord[] {
    return [...this.sessions.values()].map((s) => s.describe())
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id)
  }

  open(kind: TermKind, title: string, cwd: string, launch: Launch, env: Record<string, string>, cols: number, rows: number): Session {
    if (this.sessions.size >= MAX_SESSIONS) throw new TooMany(`At most ${MAX_SESSIONS} terminals can be open at once. Close one first.`)
    const session = new Session(kind, title, cwd, launch, env, clampCols(cols), clampRows(rows))
    session.start()
    this.sessions.set(session.id, session)
    return session
  }

  /** The plain terminals, for the next one's number: an Install tab is a shell too, but not one the person opened. */
  shells(): number {
    return [...this.sessions.values()].filter((s) => s.kind === 'shell' && !s.title.startsWith('Install ')).length
  }

  close(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    session.stop()
    for (const done of session.onClose.splice(0)) {
      try {
        done()
      } catch {
        continue
      }
    }
    for (const l of session.listeners) l.exit()
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id)
  }
}

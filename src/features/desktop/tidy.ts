/**
 * Runs the distraction plans of native.ts on this computer (the server runs where the person's desktop is) and puts
 * everything back. Before anything is changed the commands that undo it are written to a private state file
 * (<data>/desktop/tidy-<kind>.json), so `recover` at the next start undoes what a crash or a power cut left behind;
 * only what FormRec changed is put back (a setting already as wanted is left alone). Commands go through an injected
 * `exec` so tests run real shell commands instead of the vendor's.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../../store/library.js'
import { runnable, undoCommands, type Plan } from './native.js'

export type Exec = (argv: string[]) => Promise<string | undefined>
export type Hold = (argv: string[]) => Promise<{ release(): void } | undefined>

const AppliedSchema = z.array(z.object({ what: z.string().max(80), undo: z.array(z.array(z.string().max(4000)).min(1).max(40)).max(10) })).max(20)
const StateSchema = z.object({ formrec: z.literal(1), applied: AppliedSchema })
export type Applied = z.infer<typeof AppliedSchema>[number]

export const realExec: Exec = (argv) => new Promise((resolve) => {
  const [program, ...args] = argv
  if (!program) return resolve(undefined)
  execFile(program, args, { timeout: 15_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? undefined : String(stdout)))
})

/** Starts a helper and waits for its first output line (its "I hold it" signal); undefined when it exits or is silent. */
export const realHold: Hold = (argv) => new Promise((resolve) => {
  const [program, ...args] = argv
  if (!program) return resolve(undefined)
  let child: ChildProcess
  try {
    child = spawn(program, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  } catch {
    return resolve(undefined)
  }
  let settled = false
  const done = (held: boolean) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (!held) child.kill()
    resolve(held ? { release: () => { child.stdin?.end(); child.kill() } } : undefined)
  }
  const timer = setTimeout(() => done(false), 2500)
  child.on('error', () => done(false))
  child.on('exit', () => done(false))
  child.stdout?.once('data', (chunk: Buffer) => done(chunk.toString().trim().length > 0))
})

export interface Session {
  applied: Applied[]
  holds: { what: string; release(): void }[]
}

export const emptySession = (): Session => ({ applied: [], holds: [] })
export const namesOf = (s: Session): string[] => [...s.applied.map((a) => a.what), ...s.holds.map((h) => h.what)]

export const statePath = (dir: string, kind: 'hide' | 'quiet'): string => path.join(dir, `tidy-${kind}.json`)

async function writeState(file: string, applied: Applied[]): Promise<void> {
  if (!applied.length) return void (await rm(file, { force: true }))
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await atomicWrite(file, `${JSON.stringify({ formrec: 1, applied })}\n`)
}

/** Applies a plan; the undo commands are saved to `state` before the first change. */
export async function apply(plan: Plan, state: string, exec: Exec = realExec, hold: Hold = realHold): Promise<Session> {
  const pending: Applied[] = []
  const sets: string[][][] = []
  const session = emptySession()
  for (const step of plan.steps) {
    const read = await exec(step.read)
    if (!runnable(step, read)) continue
    if (step.hold) {
      const held = await hold(step.hold)
      if (held) session.holds.push({ what: step.what, release: held.release })
      continue
    }
    pending.push({ what: step.what, undo: undoCommands(step, read) })
    sets.push(step.set)
  }
  try {
    await writeState(state, pending)
  } catch {
    // Without a record that survives a crash nothing is changed: a failed change is better than a stuck one.
    return session
  }
  for (const commands of sets) for (const command of commands) if ((await exec(command)) === undefined) break
  session.applied = pending
  return session
}

async function runUndo(applied: Applied[], exec: Exec): Promise<void> {
  for (const step of [...applied].reverse()) for (const command of step.undo) await exec(command)
}

/** Puts everything back and forgets the state. */
export async function undo(session: Session, state: string, exec: Exec = realExec): Promise<void> {
  for (const h of session.holds) h.release()
  await runUndo(session.applied, exec)
  await rm(state, { force: true })
}

/** At start: undoes a state file left by a take that never ended. Returns what was put back. */
export async function recover(state: string, exec: Exec = realExec): Promise<string[]> {
  let text: string
  try {
    text = await readFile(state, 'utf8')
  } catch {
    return []
  }
  let applied: Applied[] = []
  try {
    applied = StateSchema.parse(JSON.parse(text)).applied
  } catch {
    applied = []
  }
  await runUndo(applied, exec)
  await rm(state, { force: true })
  return applied.map((a) => a.what)
}

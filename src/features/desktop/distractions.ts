/**
 * The distraction controls for a browser tab (the desktop app's shell does the same itself, src-tauri/src/system.rs):
 * what FormRec can hide and quiet on this computer, doing it for a take, and putting it back. One instance per data
 * folder, shared by the routes and the MCP tools, so a restore from either undoes what the other applied.
 */
import path from 'node:path'
import { detectEnv, hidePlan, quietPlan, type Env, type Plan } from './native.js'
import { apply, emptySession, namesOf, realExec, recover, statePath, undo, type Exec, type Hold, type Session } from './tidy.js'
import { featureDir } from '../store.js'
import { existsSync } from 'node:fs'

export interface PlanView {
  /** The settings FormRec changes for a take on this computer ([] when it can only say how). */
  changes: string[]
  guidance: string
  /** The button that opens the one-time set up, when there is one. */
  setup?: string
}

export interface DistractionStatus {
  os: Env['os']
  desktop: Env['desktop']
  hide: PlanView
  quiet: PlanView
  /** What is changed right now, by this server or by one that did not finish (a state file exists). */
  active: { hide: string[]; quiet: string[] }
}

const view = (plan: Plan): PlanView => ({
  changes: [...new Set(plan.steps.map((s) => s.what))],
  guidance: plan.guidance,
  ...(plan.setup ? { setup: plan.setup.label } : {}),
})

export class Distractions {
  private hidden: Session = emptySession()
  private quieted: Session = emptySession()

  constructor(
    private readonly dir: string,
    private readonly env: Env = detectEnv(),
    private readonly exec: Exec = realExec,
    private readonly hold?: Hold,
  ) {}

  status(): DistractionStatus {
    const pending = (kind: 'hide' | 'quiet', s: Session) => (namesOf(s).length ? namesOf(s) : existsSync(statePath(this.dir, kind)) ? ['unfinished take'] : [])
    return {
      os: this.env.os,
      desktop: this.env.desktop,
      hide: view(hidePlan(this.env)),
      quiet: view(quietPlan(this.env)),
      active: { hide: pending('hide', this.hidden), quiet: pending('quiet', this.quieted) },
    }
  }

  /** Changes what the person asked for; what is already as wanted stays and is not undone later. */
  async apply(want: { hide?: boolean; quiet?: boolean }): Promise<DistractionStatus> {
    if (want.hide && !namesOf(this.hidden).length) this.hidden = await apply(hidePlan(this.env), statePath(this.dir, 'hide'), this.exec, this.hold)
    if (want.quiet && !namesOf(this.quieted).length) this.quieted = await apply(quietPlan(this.env), statePath(this.dir, 'quiet'), this.exec, this.hold)
    return this.status()
  }

  /** Puts everything back: this server's own changes, and a state file another run left. */
  async restore(): Promise<DistractionStatus> {
    await undo(this.hidden, statePath(this.dir, 'hide'), this.exec)
    await undo(this.quieted, statePath(this.dir, 'quiet'), this.exec)
    this.hidden = emptySession()
    this.quieted = emptySession()
    await this.recover()
    return this.status()
  }

  /** At start: undoes what a take that never ended left. */
  async recover(): Promise<string[]> {
    return [...(await recover(statePath(this.dir, 'hide'), this.exec)), ...(await recover(statePath(this.dir, 'quiet'), this.exec))]
  }

  /** Opens the place to set up Do not disturb once (Shortcuts, Settings); false when this system has none. */
  async setupQuiet(): Promise<boolean> {
    const setup = quietPlan(this.env).setup
    if (!setup) return false
    return (await this.exec(setup.command)) !== undefined
  }
}

const shared = new Map<string, Distractions>()

/** Tests give a data folder a Distractions with their own environment and commands. */
export function useDistractions(dataDir: string, instance: Distractions): void {
  shared.set(path.resolve(dataDir), instance)
}

/** The one Distractions for a data folder; its state files live in <data>/desktop/. */
export async function distractionsFor(dataDir: string): Promise<Distractions> {
  const key = path.resolve(dataDir)
  let found = shared.get(key)
  if (!found) {
    found = new Distractions(await featureDir(dataDir, 'desktop'))
    shared.set(key, found)
  }
  return found
}

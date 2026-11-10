/**
 * The distraction plans run for real on Linux (R1-50, R1-51): the tidy runner of src/features/desktop/tidy.ts with the
 * plans of native.ts against xfconf-query (XFCE desktop icons), gsettings with dconf (GNOME banners) and dunst
 * (dunstctl), each on a private session bus and a private HOME. Apply, read the setting back with the tool itself, stop,
 * read it again; a take that never ended is recovered by the next start. Skips with its reason when a tool is missing
 * (apt: xfconf libglib2.0-bin dconf-gsettings-backend gsettings-desktop-schemas dunst xvfb dbus). The same plans run
 * inside the built app by setup/linux_desktop_run.mjs (tests/desktop-linux-run.test.ts).
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hidePlan, quietPlan } from '../src/features/desktop/native.js'
import { apply, namesOf, recover, statePath, undo } from '../src/features/desktop/tidy.js'

const has = (tool: string): boolean => {
  try {
    execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const need = ['dbus-daemon', 'xfconf-query', 'gsettings', 'dconf', 'Xvfb', 'dunst', 'dunstctl']
const missing = process.platform === 'linux' ? need.filter((t) => !has(t)) : ['linux']
const schemaThere = (): boolean => {
  try {
    return execFileSync('gsettings', ['list-schemas'], { encoding: 'utf8' }).includes('org.gnome.desktop.notifications')
  } catch {
    return false
  }
}
const reason = missing.length ? `needs ${missing.join(', ')}` : schemaThere() ? '' : 'needs the org.gnome.desktop.notifications schema (gsettings-desktop-schemas)'

const read = (argv: string[]): Promise<string | undefined> => new Promise((resolve) => {
  const [program, ...args] = argv
  execFile(program!, args, { timeout: 15_000 }, (error, stdout) => resolve(error ? undefined : stdout.trim()))
})
const xfconf = () => read(['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style'])
const banners = () => read(['gsettings', 'get', 'org.gnome.desktop.notifications', 'show-banners'])

describe.skipIf(Boolean(reason))('the distraction plans on a real Linux session', () => {
  const kids: ChildProcess[] = []
  const saved: Record<string, string | undefined> = {}
  let dir = ''
  let state = ''

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'formrec-distract-'))
    const home = path.join(dir, 'home')
    const run = path.join(dir, 'run')
    for (const d of [home, run]) mkdirSync(d, { recursive: true, mode: 0o700 })
    state = path.join(dir, 'state')
    const baseEnv = { ...process.env, HOME: home, XDG_RUNTIME_DIR: run, GSETTINGS_BACKEND: 'dconf', NO_AT_BRIDGE: '1' }
    const bus = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=3', `--address=unix:path=${path.join(run, 'bus')}`], { env: baseEnv, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
    kids.push(bus)
    const address = await new Promise<string>((resolve) => bus.stdio[3]!.once('data', (d) => resolve(String(d).trim())))
    const xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '800x600x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
    kids.push(xvfb)
    const display = await new Promise<string>((resolve) => xvfb.stdio[3]!.once('data', (d) => resolve(`:${String(d).trim()}`)))
    // The runner executes commands in this process's environment, so the test's environment is the private session.
    for (const [k, v] of Object.entries({ HOME: home, XDG_RUNTIME_DIR: run, DBUS_SESSION_BUS_ADDRESS: address, DISPLAY: display, GSETTINGS_BACKEND: 'dconf' })) {
      saved[k] = process.env[k]
      process.env[k] = v
    }
    kids.push(spawn('dunst', [], { env: process.env, stdio: 'ignore' }))
    for (let i = 0; i < 40 && (await read(['dunstctl', 'is-paused'])) === undefined; i++) await new Promise((r) => setTimeout(r, 100))
  }, 30_000)

  afterAll(() => {
    for (const k of kids.reverse()) k.kill('SIGKILL')
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('XFCE: the desktop icons style goes to 0 for the take and back to what it was', async () => {
    await read(['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style', '-n', '-t', 'int', '-s', '2'])
    expect(await xfconf()).toBe('2')
    const file = statePath(dir, 'hide')
    const session = await apply(hidePlan({ os: 'linux', desktop: 'xfce' }), file)
    expect(namesOf(session)).toEqual(['desktop icons'])
    expect(await xfconf()).toBe('0')
    await undo(session, file)
    expect(await xfconf()).toBe('2')
    expect(existsSync(file)).toBe(false)
  })

  it('XFCE: a property that was never set is removed again, not left at 2 or 0', async () => {
    await read(['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style', '-r'])
    expect(await xfconf()).toBeUndefined()
    const file = statePath(dir, 'hide')
    const session = await apply(hidePlan({ os: 'linux', desktop: 'xfce' }), file)
    expect(await xfconf()).toBe('0')
    await undo(session, file)
    expect(await xfconf()).toBeUndefined()
  })

  it('XFCE: a take that never ended is put back by the next start', async () => {
    await read(['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style', '-n', '-t', 'int', '-s', '1'])
    const file = statePath(dir, 'hide')
    await apply(hidePlan({ os: 'linux', desktop: 'xfce' }), file)
    expect(await xfconf()).toBe('0')
    expect(existsSync(file)).toBe(true)
    // The process "dies" here: nothing calls undo. The next start:
    expect(await recover(file)).toEqual(['desktop icons'])
    expect(await xfconf()).toBe('1')
    expect(existsSync(file)).toBe(false)
  })

  it('GNOME: banners go off for the take and on again', async () => {
    await read(['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true'])
    const file = statePath(dir, 'quiet')
    const session = await apply(quietPlan({ os: 'linux', desktop: 'gnome' }), file)
    expect(namesOf(session)).toEqual(['notification banners'])
    expect(await banners()).toBe('false')
    await undo(session, file)
    expect(await banners()).toBe('true')
  })

  it('GNOME: a setting already off is left alone and nothing is written', async () => {
    await read(['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'false'])
    const file = statePath(dir, 'quiet')
    const session = await apply(quietPlan({ os: 'linux', desktop: 'gnome' }), file)
    expect(namesOf(session)).toEqual([])
    expect(existsSync(file)).toBe(false)
    await undo(session, file)
    expect(await banners()).toBe('false')
  })

  it('GNOME: banners left off by a crash are turned on by the next start', async () => {
    await read(['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true'])
    const file = statePath(dir, 'quiet')
    await apply(quietPlan({ os: 'linux', desktop: 'gnome' }), file)
    expect(await banners()).toBe('false')
    expect(await recover(file)).toEqual(['notification banners'])
    expect(await banners()).toBe('true')
  })

  it('dunst: paused for the take and resumed after; a crash is recovered', async () => {
    const plan = quietPlan({ os: 'linux', desktop: 'other' })
    const file = statePath(dir, 'quiet')
    expect(await read(['dunstctl', 'is-paused'])).toBe('false')
    const session = await apply(plan, file)
    expect(namesOf(session)).toContain('dunst')
    expect(await read(['dunstctl', 'is-paused'])).toBe('true')
    await undo(session, file)
    expect(await read(['dunstctl', 'is-paused'])).toBe('false')
    await apply(plan, file)
    expect(await read(['dunstctl', 'is-paused'])).toBe('true')
    expect(await recover(file)).toContain('dunst')
    expect(await read(['dunstctl', 'is-paused'])).toBe('false')
  })
})

if (reason) console.warn(`desktop-linux-distractions: skipped, ${reason}`)

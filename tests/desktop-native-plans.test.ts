/**
 * The desktop feature's distraction plans (native.ts): the exact commands, registry values and D-Bus call per system,
 * and the runner (tidy.ts) with real shell commands: state written before the change, only what was changed is put
 * back, a crash is recovered at the next start. Mirrors the Rust tests in src-tauri/src/system.rs.
 */
import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  detectEnv, GNOME_ICON_EXTENSIONS, hidePlan, INHIBIT_CALL, INHIBIT_SCRIPT, linuxDesktop, parseRegDword, quietPlan, runnable, undoCommands,
  type Env, type Plan,
} from '../src/features/desktop/native.js'
import { apply, emptySession, namesOf, realHold, recover, statePath, undo } from '../src/features/desktop/tidy.js'
import { tempDir } from './helpers.js'

const MAC: Env = { os: 'macos', desktop: 'other' }
const WIN: Env = { os: 'windows', desktop: 'other' }
const GNOME: Env = { os: 'linux', desktop: 'gnome' }
const KDE: Env = { os: 'linux', desktop: 'kde' }
const XFCE: Env = { os: 'linux', desktop: 'xfce' }
const ADVANCED = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced`
const NOTIFY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings`

describe('the system and desktop are read from the platform', () => {
  it('maps platforms and XDG_CURRENT_DESKTOP lists', () => {
    expect(detectEnv('darwin', undefined)).toEqual(MAC)
    expect(detectEnv('win32', undefined)).toEqual(WIN)
    expect(detectEnv('linux', 'ubuntu:GNOME')).toEqual(GNOME)
    expect(linuxDesktop('KDE')).toBe('kde')
    expect(linuxDesktop('XFCE')).toBe('xfce')
    expect(linuxDesktop('sway')).toBe('other')
    expect(linuxDesktop(undefined)).toBe('other')
  })
})

describe('hide desktop icons (R1-50)', () => {
  it('macOS: Finder CreateDesktop false then restart Finder; menu bar and Dock through System Events', () => {
    const plan = hidePlan(MAC)
    expect(plan.steps.map((s) => s.what)).toEqual(['desktop icons', 'menu bar', 'Dock'])
    expect(plan.steps[0]!.set).toEqual([['defaults', 'write', 'com.apple.finder', 'CreateDesktop', '-bool', 'false'], ['killall', 'Finder']])
    expect(undoCommands(plan.steps[0]!, undefined)).toEqual([['defaults', 'delete', 'com.apple.finder', 'CreateDesktop'], ['killall', 'Finder']])
    expect(runnable(plan.steps[0]!, undefined)).toBe(true)
    expect(runnable(plan.steps[0]!, '0\n')).toBe(false)
    expect(runnable(plan.steps[1]!, 'true\n')).toBe(false)
    expect(runnable(plan.steps[1]!, undefined)).toBe(false)
  })

  it('Windows: the HideIcons value, then the shell change notification', () => {
    const [step] = hidePlan(WIN).steps
    expect(step!.read).toEqual(['reg', 'query', ADVANCED, '/v', 'HideIcons'])
    expect(step!.set[0]).toEqual(['reg', 'add', ADVANCED, '/v', 'HideIcons', '/t', 'REG_DWORD', '/d', '1', '/f'])
    expect(step!.set[1]![0]).toBe('powershell')
    expect(step!.set[1]!.at(-1)).toContain('SHChangeNotify(0x08000000, 0,')
  })

  it('Windows: the old value is put back, or the value deleted when there was none', () => {
    const [step] = hidePlan(WIN).steps
    const was = `\r\n${ADVANCED}\r\n    HideIcons    REG_DWORD    0x0\r\n\r\n`
    expect(parseRegDword(was, 'HideIcons')).toBe(0)
    expect(runnable(step!, was)).toBe(true)
    expect(undoCommands(step!, was)).toEqual([['reg', 'add', ADVANCED, '/v', 'HideIcons', '/t', 'REG_DWORD', '/d', '0', '/f']])
    expect(runnable(step!, undefined)).toBe(true)
    expect(undoCommands(step!, undefined)).toEqual([['reg', 'delete', ADVANCED, '/v', 'HideIcons', '/f']])
    expect(runnable(step!, `${ADVANCED}\n    HideIcons    REG_DWORD    0x1\n`)).toBe(false)
    expect(parseRegDword('    Other    REG_SZ    1', 'Other')).toBeUndefined()
  })

  it('GNOME: disables whichever desktop-icons extension is enabled and enables it again', () => {
    const plan = hidePlan(GNOME)
    expect(plan.steps).toHaveLength(GNOME_ICON_EXTENSIONS.length)
    const ding = plan.steps[0]!
    expect(ding.set).toEqual([['gnome-extensions', 'disable', 'ding@rastersoft.com']])
    expect(undoCommands(ding, '')).toEqual([['gnome-extensions', 'enable', 'ding@rastersoft.com']])
    expect(runnable(ding, 'a@b\nding@rastersoft.com\n')).toBe(true)
    expect(runnable(ding, 'a@b\n')).toBe(false)
  })

  it('XFCE: icon style 0, and the old style (or a reset) afterwards', () => {
    const [step] = hidePlan(XFCE).steps
    expect(step!.set[0]!.join(' ')).toBe('xfconf-query -c xfce4-desktop -p /desktop-icons/style -n -t int -s 0')
    expect(undoCommands(step!, '2\n')).toEqual([['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style', '-s', '2']])
    expect(undoCommands(step!, undefined)).toEqual([['xfconf-query', '-c', 'xfce4-desktop', '-p', '/desktop-icons/style', '-r']])
    expect(runnable(step!, '0')).toBe(false)
  })

  it('KDE and other desktops have no setting an app may change, and say where it is', () => {
    expect(hidePlan(KDE).steps).toEqual([])
    expect(hidePlan(KDE).guidance).toContain('KDE Plasma')
    expect(hidePlan({ os: 'linux', desktop: 'other' }).steps).toEqual([])
  })
})

describe('do not disturb (R1-51)', () => {
  it('macOS: runs the Focus shortcuts only when they exist, and offers to open the Shortcuts editor', () => {
    const plan = quietPlan(MAC)
    const [step] = plan.steps
    expect(step!.set).toEqual([['shortcuts', 'run', 'FormRec Focus On']])
    expect(undoCommands(step!, undefined)).toEqual([['shortcuts', 'run', 'FormRec Focus Off']])
    expect(runnable(step!, 'Other\nFormRec Focus On\nFormRec Focus Off\n')).toBe(true)
    expect(runnable(step!, 'Other\n')).toBe(false)
    expect(runnable(step!, undefined)).toBe(false)
    expect(plan.setup).toEqual({ label: 'Set up Focus', command: ['open', 'shortcuts://create-shortcut'] })
  })

  it('Windows: the Notifications master switch in the registry, restored, with Settings as the fallback', () => {
    const plan = quietPlan(WIN)
    const [step] = plan.steps
    expect(step!.set).toEqual([['reg', 'add', NOTIFY, '/v', 'NOC_GLOBAL_SETTING_TOASTS_ENABLED', '/t', 'REG_DWORD', '/d', '0', '/f']])
    const on = `${NOTIFY}\n    NOC_GLOBAL_SETTING_TOASTS_ENABLED    REG_DWORD    0x1\n`
    expect(undoCommands(step!, on)).toEqual([['reg', 'add', NOTIFY, '/v', 'NOC_GLOBAL_SETTING_TOASTS_ENABLED', '/t', 'REG_DWORD', '/d', '1', '/f']])
    expect(runnable(step!, on)).toBe(true)
    expect(plan.setup!.command.at(-1)).toBe('ms-settings:notifications')
  })

  it('GNOME: show-banners false, put back to true', () => {
    const [step] = quietPlan(GNOME).steps
    expect(step!.set).toEqual([['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'false']])
    expect(undoCommands(step!, 'true')).toEqual([['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true']])
    expect(runnable(step!, 'false\n')).toBe(false)
  })

  it('KDE and others: a held org.freedesktop.Notifications.Inhibit, and dunst', () => {
    const plan = quietPlan(KDE)
    const hold = plan.steps[0]!.hold!
    expect(hold.slice(0, 2)).toEqual(['python3', '-c'])
    expect(hold[2]).toBe(INHIBIT_SCRIPT)
    expect(INHIBIT_SCRIPT).toContain("'org.freedesktop.Notifications', '/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'Inhibit'")
    expect(INHIBIT_CALL).toContain('org.freedesktop.Notifications.Inhibit')
    expect(plan.steps[1]!.set).toEqual([['dunstctl', 'set-paused', 'true']])
  })

  it('every system has guidance', () => {
    for (const env of [MAC, WIN, GNOME, KDE, XFCE]) {
      expect(hidePlan(env).guidance.length).toBeGreaterThan(20)
      expect(quietPlan(env).guidance.length).toBeGreaterThan(20)
    }
  })
})

const sh = (script: string): string[] => ['sh', '-c', script]

describe('applying, restoring and recovering', () => {
  it('writes the undo commands before the change, restores only what changed, and forgets the state', async () => {
    const dir = await tempDir('formrec-tidy-')
    const flag = path.join(dir, 'flag')
    const state = statePath(dir, 'hide')
    let stateWhenChanging = ''
    const plan: Plan = {
      guidance: '',
      steps: [{
        what: 'a flag',
        read: sh('echo off'),
        wanted: { kind: 'differs', value: 'on' },
        set: [sh(`echo on > ${flag}`)],
        undo: { kind: 'fixed', commands: [sh(`rm -f ${flag}`)] },
      }, {
        what: 'already so',
        read: sh('echo on'),
        wanted: { kind: 'differs', value: 'on' },
        set: [sh('exit 1')],
        undo: { kind: 'fixed', commands: [sh('exit 1')] },
      }],
    }
    const exec = async (argv: string[]): Promise<string | undefined> => {
      if (argv[2]?.startsWith('echo on >')) stateWhenChanging = await readFile(state, 'utf8')
      const { execFileSync } = await import('node:child_process')
      try { return execFileSync(argv[0]!, argv.slice(1), { encoding: 'utf8' }) } catch { return undefined }
    }
    const session = await apply(plan, state, exec)
    expect(existsSync(flag)).toBe(true)
    expect(namesOf(session)).toEqual(['a flag'])
    expect(JSON.parse(stateWhenChanging)).toMatchObject({ formrec: 1, applied: [{ what: 'a flag' }] })
    await undo(session, state, exec)
    expect(existsSync(flag)).toBe(false)
    expect(existsSync(state)).toBe(false)
  })

  it('puts back what a take that never ended left, once', async () => {
    const dir = await tempDir('formrec-tidy-')
    const flag = path.join(dir, 'left-behind')
    await writeFile(flag, 'on')
    const state = statePath(dir, 'quiet')
    await writeFile(state, JSON.stringify({ formrec: 1, applied: [{ what: 'a flag', undo: [sh(`rm -f ${flag}`)] }] }))
    const { execFileSync } = await import('node:child_process')
    const exec = async (argv: string[]) => { try { return execFileSync(argv[0]!, argv.slice(1), { encoding: 'utf8' }) } catch { return undefined } }
    expect(await recover(state, exec)).toEqual(['a flag'])
    expect(existsSync(flag)).toBe(false)
    expect(existsSync(state)).toBe(false)
    expect(await recover(state, exec)).toEqual([])
  })

  it('drops a damaged or foreign state file without running it', async () => {
    const dir = await tempDir('formrec-tidy-')
    const state = statePath(dir, 'hide')
    await writeFile(state, JSON.stringify({ formrec: 2, applied: [{ what: 'x', undo: [['false']] }] }))
    const ran: string[][] = []
    expect(await recover(state, async (argv) => { ran.push(argv); return '' })).toEqual([])
    expect(ran).toEqual([])
    expect(existsSync(state)).toBe(false)
  })

  it('a step that is not wanted changes nothing and writes no state', async () => {
    const dir = await tempDir('formrec-tidy-')
    const state = statePath(dir, 'hide')
    const plan: Plan = { guidance: '', steps: [{ what: 'so', read: ['x'], wanted: { kind: 'differs', value: 'on' }, set: [['boom']], undo: { kind: 'fixed', commands: [] } }] }
    const ran: string[][] = []
    const session = await apply(plan, state, async (argv) => { ran.push(argv); return 'on' })
    expect(ran).toEqual([['x']])
    expect(namesOf(session)).toEqual([])
    expect(existsSync(state)).toBe(false)
  })

  it('a hold lasts until it is released; a silent helper is not a hold', async () => {
    const dir = await tempDir('formrec-tidy-')
    const state = statePath(dir, 'quiet')
    const plan: Plan = { guidance: '', steps: [{ what: 'held', read: ['x'], wanted: { kind: 'hold' }, set: [], undo: { kind: 'fixed', commands: [] }, hold: ['inhibit'] }] }
    let released = 0
    const session = await apply(plan, state, async () => 'ok', async (argv) => (argv[0] === 'inhibit' ? { release: () => { released += 1 } } : undefined))
    expect(namesOf(session)).toEqual(['held'])
    await undo(session, state, async () => '')
    expect(released).toBe(1)
    expect(namesOf(await apply(plan, state, async () => 'ok', async () => undefined))).toEqual([])
    expect(namesOf(emptySession())).toEqual([])
  })

  it('a real helper that prints its signal is held until released and then exits; a silent one is not held', async () => {
    const held = await realHold(sh('echo 7; cat > /dev/null'))
    expect(held).toBeDefined()
    held!.release()
    expect(await realHold(sh('exit 1'))).toBeUndefined()
    expect(await realHold(['no-such-program-formrec'])).toBeUndefined()
  })
})

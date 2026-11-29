/**
 * The walkthrough helpers an Android phone gets over adb during a take: "show taps" on (a dot where a finger
 * touches), and optionally the status bar in SystemUI's demo mode (a fixed clock, a full battery, full signal, no
 * notification icons). Both are read first and put back after the take, including when the take ends badly: the
 * saved state is kept in memory and restoreAll() runs at the app's stop. The command lists are pure and unit tested.
 */
import { runFor } from './discover.js'

export interface AdbSettingsState {
  serial: string
  /** The value of system show_touches before the take ("0", "1" or "null" when unset). */
  showTouches?: string
  /** The value of global sysui_demo_allowed before the take, when demo mode was turned on. */
  demoAllowed?: string
}

/** adb arguments for one device. */
export const onDevice = (serial: string, ...args: string[]): string[] => ['-s', serial, ...args]

export const readShowTouches = (serial: string): string[] => onDevice(serial, 'shell', 'settings', 'get', 'system', 'show_touches')
export const writeShowTouches = (serial: string, value: string): string[] =>
  value === 'null' ? onDevice(serial, 'shell', 'settings', 'delete', 'system', 'show_touches') : onDevice(serial, 'shell', 'settings', 'put', 'system', 'show_touches', value)
export const readDemoAllowed = (serial: string): string[] => onDevice(serial, 'shell', 'settings', 'get', 'global', 'sysui_demo_allowed')
export const readSdk = (serial: string): string[] => onDevice(serial, 'shell', 'getprop', 'ro.build.version.sdk')

const demo = (serial: string, command: string, extras: [string, string][] = []): string[] =>
  onDevice(serial, 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', command, ...extras.flatMap(([k, v]) => ['-e', k, v]))

/** Demo mode on: the clock at 9:41, the battery full and not charging, full Wi-Fi and mobile bars, no notification icons. */
export function demoModeOn(serial: string): string[][] {
  return [
    onDevice(serial, 'shell', 'settings', 'put', 'global', 'sysui_demo_allowed', '1'),
    demo(serial, 'enter'),
    demo(serial, 'clock', [['hhmm', '0941']]),
    demo(serial, 'battery', [['level', '100'], ['plugged', 'false']]),
    demo(serial, 'network', [['wifi', 'show'], ['level', '4']]),
    demo(serial, 'network', [['mobile', 'show'], ['datatype', 'none'], ['level', '4']]),
    demo(serial, 'notifications', [['visible', 'false']]),
  ]
}

/** Demo mode off, and the setting that allows it put back as it was. */
export function demoModeOff(serial: string, allowedBefore: string): string[][] {
  const put = allowedBefore === 'null'
    ? onDevice(serial, 'shell', 'settings', 'delete', 'global', 'sysui_demo_allowed')
    : onDevice(serial, 'shell', 'settings', 'put', 'global', 'sysui_demo_allowed', allowedBefore)
  return [demo(serial, 'exit'), put]
}

/** "1\n" -> "1"; anything that is not a short token reads as unset. */
export function settingValue(out: string): string {
  const v = out.trim()
  return /^[\w.-]{1,16}$/.test(v) ? v : 'null'
}

export type Runner = (cmd: string, args: string[]) => Promise<string>

/** Applies and restores the helpers for the takes running now; one entry per device. */
export class AdbHelpers {
  private readonly held = new Map<string, AdbSettingsState>()

  constructor(private readonly adb: () => Promise<string | undefined>, private readonly run: Runner = (c, a) => runFor(c, a, 10_000)) {}

  async apply(serial: string, want: { showTaps: boolean; demoMode: boolean }): Promise<string[]> {
    const adb = await this.adb()
    if (!adb) return ['adb is not installed']
    const problems: string[] = []
    const state: AdbSettingsState = { ...(this.held.get(serial) ?? { serial }) }
    if (want.showTaps && state.showTouches === undefined) {
      try {
        state.showTouches = settingValue(await this.run(adb, readShowTouches(serial)))
        await this.run(adb, writeShowTouches(serial, '1'))
      } catch (error) {
        delete state.showTouches
        problems.push(`show taps: ${(error as Error).message}`)
      }
    }
    if (want.demoMode && state.demoAllowed === undefined) {
      try {
        state.demoAllowed = settingValue(await this.run(adb, readDemoAllowed(serial)))
        for (const args of demoModeOn(serial)) await this.run(adb, args)
      } catch (error) {
        problems.push(`clean status bar: ${(error as Error).message}`)
      }
    }
    this.held.set(serial, state)
    return problems
  }

  async restore(serial: string): Promise<void> {
    const state = this.held.get(serial)
    if (!state) return
    this.held.delete(serial)
    const adb = await this.adb()
    if (!adb) return
    if (state.showTouches !== undefined) await this.run(adb, writeShowTouches(serial, state.showTouches)).catch(() => undefined)
    if (state.demoAllowed !== undefined) for (const args of demoModeOff(serial, state.demoAllowed)) await this.run(adb, args).catch(() => undefined)
  }

  async restoreAll(): Promise<void> {
    for (const serial of [...this.held.keys()]) await this.restore(serial)
  }

  holding(): string[] {
    return [...this.held.keys()]
  }
}

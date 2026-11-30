/**
 * The studio's Phone panel as data (issue #7): what the server (GET /api/phone/sources) and the desktop app's shell
 * (phone_ios_devices) found, turned into the list of sources the panel offers, with a note for each that cannot be
 * used yet and what to do about it. No DOM: tests/phone-capture-client.test.ts runs it in Node.
 */

export interface AndroidDevice { serial: string; state: string; link: 'usb' | 'wifi' | 'emulator'; name: string }
export interface Simulator { udid: string; name: string; runtime: string }
export interface AirPlayWindow { id: number; owner: string; width: number; height: number }
export interface ServerSources {
  platform: string
  adb: { found: boolean; howTo: string }
  ffmpeg: boolean
  scrcpy: string
  android: AndroidDevice[]
  simulators: Simulator[]
  airplay: AirPlayWindow[]
}
/** An iPhone or iPad the shell sees as a capture device (macOS, the desktop app). */
export interface IosDevice {
  id: string
  name: string
  model: string
  /** The window's own camera list (getUserMedia) shows it too: the web view sees the device after the shell's opt-in. */
  seenByWindow?: boolean
}
export interface ShellView { desktop: boolean; mac: boolean; devices: IosDevice[]; error?: string }

export type SourceKey = string
export interface SourceOption {
  key: SourceKey
  kind: 'ios-usb' | 'android' | 'simulator' | 'airplay' | 'file'
  label: string
  detail: string
  /** Empty when it can be recorded now; else why not and what to do. */
  blocked: string
  /** What the server's feed/start takes (the file source's id is added when a file is chosen). */
  source: Record<string, unknown>
  /** Touches show in the picture (Android with show taps); iOS mirrors never show them. */
  touches: 'shown' | 'never' | 'optional'
}

export const IOS_TOUCH_NOTE = 'iPhone and iPad mirrors never show touches: point at what you tap with words, or tap slowly.'

const androidState = (state: string): string =>
  state === 'unauthorized' ? 'Unlock the phone and accept "Allow USB debugging" for this computer, then click Refresh.'
    : state === 'offline' ? 'adb sees the phone but it is offline: unplug and plug it in again, or restart adb.'
      : state === 'no permissions' ? 'This computer may not open the phone: on Linux add a udev rule for it (see the adb documentation).'
        : state === 'device' ? '' : `adb says the phone is "${state}".`

/** The sources in the order the panel lists them. */
export function sourceOptions(server: ServerSources | undefined, shell: ShellView): SourceOption[] {
  const out: SourceOption[] = []
  for (const d of shell.devices) {
    out.push({ key: `ios:${d.id}`, kind: 'ios-usb', label: `Phone (${d.name})`, detail: `${d.model || 'iPhone or iPad'} on USB, screen and sound${d.seenByWindow ? ' (the window lists it as a camera too)' : ''}`, blocked: '', source: { kind: 'ios-usb', name: d.name }, touches: 'never' })
  }
  for (const d of server?.android ?? []) {
    const link = d.link === 'emulator' ? 'Android emulator' : d.link === 'wifi' ? 'Android over Wi-Fi' : 'Android on USB'
    const blocked = androidState(d.state) || (server?.ffmpeg ? '' : 'Recording an Android phone needs FFmpeg: install it (brew install ffmpeg on a Mac), then click Refresh.')
    out.push({ key: `android:${d.serial}`, kind: 'android', label: `Phone (${d.name})`, detail: `${link}, screen and sound on Android 11 and later`, blocked, source: { kind: 'android', serial: d.serial }, touches: 'optional' })
  }
  for (const s of server?.simulators ?? []) {
    out.push({ key: `sim:${s.udid}`, kind: 'simulator', label: `Simulator (${s.name})`, detail: `${s.runtime}, picture only`, blocked: '', source: { kind: 'simulator', udid: s.udid }, touches: 'never' })
  }
  for (const w of server?.airplay ?? []) {
    out.push({ key: `airplay:${w.id}`, kind: 'airplay', label: 'AirPlay mirror', detail: `The mirror window, ${w.width} x ${w.height} px`, blocked: server?.ffmpeg ? '' : 'Recording the mirror window needs FFmpeg: install it, then click Refresh.', source: { kind: 'airplay', window: w.id }, touches: 'never' })
  }
  out.push({ key: 'file', kind: 'file', label: 'A phone recording', detail: 'A video made on the phone, played here while you narrate', blocked: '', source: { kind: 'file' }, touches: 'shown' })
  return out
}

/** The panel's notes about what is not there, one line each. */
export function missingNotes(server: ServerSources | undefined, shell: ShellView): string[] {
  const notes: string[] = []
  if (!shell.mac) notes.push('An iPhone or iPad over USB needs a Mac (the FormRec app on macOS). Use AirPlay to a Mac, or import a recording made on the phone.')
  else if (!shell.desktop) notes.push('An iPhone or iPad over USB is recorded by the FormRec app: open it, plug the phone in, unlock it and tap Trust.')
  else if (shell.error) notes.push(`iPhone over USB: ${shell.error}`)
  else if (!shell.devices.length) notes.push('No iPhone or iPad on USB: plug it in, unlock it, tap Trust, wait a few seconds, then click Refresh.')
  if (server && !server.adb.found) notes.push(`Android: ${server.adb.howTo}`)
  else if (server && server.android.length === 0) notes.push('No Android phone: turn on USB debugging (Settings, About phone, tap Build number seven times, then Developer options, USB debugging), plug it in and accept the prompt. Over Wi-Fi: adb pair, then adb connect.')
  if (server?.platform === 'darwin' && server.airplay.length === 0) notes.push('AirPlay: on the iPhone open Control Center, Screen Mirroring, and pick this Mac (System Settings, General, AirDrop and Handoff, AirPlay Receiver must be on).')
  return notes
}

/** The note on touches for a chosen source. */
export function touchNote(option: SourceOption | undefined, showTaps: boolean): string {
  if (!option) return ''
  if (option.kind === 'simulator') return 'The Simulator does not draw touches: say what you tap.'
  if (option.touches === 'never') return IOS_TOUCH_NOTE
  if (option.touches === 'optional') return showTaps ? 'Show taps is turned on for the take and put back afterwards.' : 'Touches are not shown.'
  return ''
}

/** Keeps the chosen source when it is still offered after a refresh. */
export function stillOffered(options: SourceOption[], key: SourceKey | undefined): SourceKey | undefined {
  return key && options.some((o) => o.key === key && !o.blocked) ? key : undefined
}

/** mm:ss of a length in ms. */
export function clockText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

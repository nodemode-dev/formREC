/**
 * The desktop feature's distraction controls as data (R1-50 hide desktop icons, R1-51 do not disturb): for each
 * operating system and Linux desktop, the exact commands, registry values and D-Bus call that tidy the desktop for a
 * take and put it back. Pure functions, unit tested on any platform (tests/desktop-native-plans.test.ts); `tidy.ts`
 * runs them. src-tauri/src/system.rs holds the same plans for the desktop app's shell and the two are kept equal on
 * purpose: the shell runs them when the studio is inside the app, this server runs them for a browser tab.
 *
 * Sources: Apple's Shortcuts User Guide ("Run shortcuts from the command line": `shortcuts run`, `shortcuts list`;
 * "Run a shortcut from a URL": `shortcuts://create-shortcut`), the Windows Notifications settings (Microsoft documents
 * no call that toggles Do not disturb, so the Settings master switch's registry value is used, with
 * `ms-settings:notifications` as the fallback), and `SHChangeNotify` (Win32 shell notification).
 */

export type Os = 'macos' | 'windows' | 'linux'
export type LinuxDesktop = 'gnome' | 'kde' | 'xfce' | 'other'
export interface Env { os: Os; desktop: LinuxDesktop }

export type Wanted =
  | { kind: 'differs'; value: string }
  | { kind: 'differsOrUnset'; value: string }
  | { kind: 'listed'; item: string }
  | { kind: 'regDword'; value: number }
  | { kind: 'hold' }

export type Undo =
  | { kind: 'fixed'; commands: string[][] }
  | { kind: 'reg'; key: string; name: string }
  | { kind: 'xfconf'; channel: string; prop: string }

export interface Step {
  what: string
  read: string[]
  wanted: Wanted
  set: string[][]
  undo: Undo
  /** A process that holds the change until it exits or its input closes (`set` is then unused). */
  hold?: string[]
}

export interface Plan {
  steps: Step[]
  guidance: string
  /** A command that opens the place to set up what the plan needs once, with its button label. */
  setup?: { label: string; command: string[] }
}

/** The Linux desktop from `XDG_CURRENT_DESKTOP` (a colon separated list such as `ubuntu:GNOME`). */
export function linuxDesktop(xdg: string | undefined): LinuxDesktop {
  const parts = (xdg ?? '').toLowerCase().split(':')
  if (parts.includes('kde')) return 'kde'
  if (parts.includes('xfce')) return 'xfce'
  if (['gnome', 'unity', 'ubuntu', 'pop'].some((p) => parts.includes(p))) return 'gnome'
  return 'other'
}

export function detectEnv(platform: string = process.platform, xdg: string | undefined = process.env.XDG_CURRENT_DESKTOP): Env {
  if (platform === 'darwin') return { os: 'macos', desktop: 'other' }
  if (platform === 'win32') return { os: 'windows', desktop: 'other' }
  return { os: 'linux', desktop: linuxDesktop(xdg) }
}

const osa = (script: string): string[] => ['osascript', '-e', script]

// ---------- registry and shell commands (Windows) ----------

const ADVANCED = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced`
const NOTIFY_SETTINGS = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings`

export const regQuery = (key: string, name: string): string[] => ['reg', 'query', key, '/v', name]
export const regSet = (key: string, name: string, value: number): string[] => ['reg', 'add', key, '/v', name, '/t', 'REG_DWORD', '/d', String(value), '/f']
export const regDelete = (key: string, name: string): string[] => ['reg', 'delete', key, '/v', name, '/f']

/** The DWORD in `reg query` output (`    HideIcons    REG_DWORD    0x1`); undefined when absent or another type. */
export function parseRegDword(output: string, name: string): number | undefined {
  for (const line of output.split(/\r?\n/)) {
    const [n, type, value] = line.trim().split(/\s+/)
    if (n === name && type === 'REG_DWORD' && value && /^(0x)?[0-9a-f]+$/i.test(value)) return Number.parseInt(value.replace(/^0x/i, ''), 16)
  }
  return undefined
}

/** Tells Explorer the shell's state changed: SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, NULL, NULL). */
export const SHELL_REFRESH: string[] = [
  'powershell', '-NoProfile', '-NonInteractive', '-Command',
  'Add-Type -Namespace FormRec -Name Shell -MemberDefinition \'[DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, int f, System.IntPtr a, System.IntPtr b);\'; [FormRec.Shell]::SHChangeNotify(0x08000000, 0, [System.IntPtr]::Zero, [System.IntPtr]::Zero)',
]

/**
 * A session-bus connection that holds org.freedesktop.Notifications.Inhibit until its input closes; it prints the
 * cookie when the call worked and exits printing nothing when the daemon has no Inhibit (GNOME Shell has none; KDE
 * Plasma has). The inhibition ends with the connection, so it also ends if FormRec dies.
 */
export const INHIBIT_SCRIPT = "import sys\nfrom gi.repository import Gio, GLib\nc = Gio.bus_get_sync(Gio.BusType.SESSION, None)\nr = c.call_sync('org.freedesktop.Notifications', '/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'Inhibit', GLib.Variant('(ssa{sv})', ('FormRec', 'Recording a take', {})), GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 2000, None)\nprint(r.unpack()[0], flush=True)\nsys.stdin.read()\n"

/** The same call by hand, for the guidance and the tests. */
export const INHIBIT_CALL: string[] = [
  'gdbus', 'call', '--session', '--dest', 'org.freedesktop.Notifications', '--object-path', '/org/freedesktop/Notifications',
  '--method', 'org.freedesktop.Notifications.Inhibit', 'FormRec', 'Recording a take', '{}',
]

// ---------- the plans ----------

/** The desktop-icons extensions GNOME desktops ship: Ubuntu's Desktop Icons NG (two builds), Pop and older GNOME's. */
export const GNOME_ICON_EXTENSIONS = [
  'ding@rastersoft.com',
  'gtk4-ding@smedius.gitlab.com',
  'desktop-icons@csoriano',
  'desktop-icons@gnome-shell-extensions.gcampax.github.com',
] as const

const gnomeExtension = (uuid: string): Step => ({
  what: 'desktop icons',
  read: ['gnome-extensions', 'list', '--enabled'],
  wanted: { kind: 'listed', item: uuid },
  set: [['gnome-extensions', 'disable', uuid]],
  undo: { kind: 'fixed', commands: [['gnome-extensions', 'enable', uuid]] },
})

const SYSTEM_EVENTS = 'tell application "System Events" to'

export function hidePlan(env: Env): Plan {
  if (env.os === 'macos') {
    return {
      steps: [
        {
          what: 'desktop icons',
          read: ['defaults', 'read', 'com.apple.finder', 'CreateDesktop'],
          wanted: { kind: 'differsOrUnset', value: '0' },
          set: [['defaults', 'write', 'com.apple.finder', 'CreateDesktop', '-bool', 'false'], ['killall', 'Finder']],
          undo: { kind: 'fixed', commands: [['defaults', 'delete', 'com.apple.finder', 'CreateDesktop'], ['killall', 'Finder']] },
        },
        {
          what: 'menu bar',
          read: osa(`${SYSTEM_EVENTS} get autohide menu bar of dock preferences`),
          wanted: { kind: 'differs', value: 'true' },
          set: [osa(`${SYSTEM_EVENTS} set autohide menu bar of dock preferences to true`)],
          undo: { kind: 'fixed', commands: [osa(`${SYSTEM_EVENTS} set autohide menu bar of dock preferences to false`)] },
        },
        {
          what: 'Dock',
          read: osa(`${SYSTEM_EVENTS} get autohide of dock preferences`),
          wanted: { kind: 'differs', value: 'true' },
          set: [osa(`${SYSTEM_EVENTS} set autohide of dock preferences to true`)],
          undo: { kind: 'fixed', commands: [osa(`${SYSTEM_EVENTS} set autohide of dock preferences to false`)] },
        },
      ],
      guidance: 'Widgets on the desktop: Control-click the desktop, Edit Widgets, and remove them, or turn off Show Widgets in System Settings, Desktop & Dock.',
    }
  }
  if (env.os === 'windows') {
    return {
      steps: [{
        what: 'desktop icons',
        read: regQuery(ADVANCED, 'HideIcons'),
        wanted: { kind: 'regDword', value: 1 },
        set: [regSet(ADVANCED, 'HideIcons', 1), SHELL_REFRESH],
        undo: { kind: 'reg', key: ADVANCED, name: 'HideIcons' },
      }],
      guidance: 'Taskbar: Settings, Personalization, Taskbar, Taskbar behaviors, Automatically hide the taskbar. If the icons stay, right-click the desktop, View, and clear Show desktop icons.',
    }
  }
  if (env.desktop === 'gnome') {
    return {
      steps: GNOME_ICON_EXTENSIONS.map(gnomeExtension),
      guidance: 'On GNOME the top bar stays; recording one window instead of the whole screen leaves it out. If your desktop has no desktop-icons extension, there are no icons to hide.',
    }
  }
  if (env.desktop === 'xfce') {
    const prop = '/desktop-icons/style'
    return {
      steps: [{
        what: 'desktop icons',
        read: ['xfconf-query', '-c', 'xfce4-desktop', '-p', prop],
        wanted: { kind: 'differsOrUnset', value: '0' },
        set: [['xfconf-query', '-c', 'xfce4-desktop', '-p', prop, '-n', '-t', 'int', '-s', '0']],
        undo: { kind: 'xfconf', channel: 'xfce4-desktop', prop },
      }],
      guidance: 'The XFCE panel can be set to hide itself in Settings, Panel, Display, Automatically show and hide the panel.',
    }
  }
  if (env.desktop === 'kde') {
    return {
      steps: [],
      guidance: "KDE Plasma gives apps no setting for this: right-click the desktop, Configure Desktop and Wallpaper, Icons, and turn off the icons (or use Show Desktop Icons in the desktop's menu), and right-click the panel, Enter Edit Mode, to make it auto-hide. Recording one window leaves all of it out.",
    }
  }
  return {
    steps: [],
    guidance: 'This desktop has no setting FormRec knows to change: hide its desktop icons and panel by hand, or record one window instead of the whole screen.',
  }
}

export function quietPlan(env: Env): Plan {
  if (env.os === 'macos') {
    return {
      steps: [{
        what: 'Focus',
        read: ['shortcuts', 'list'],
        wanted: { kind: 'listed', item: 'FormRec Focus On' },
        set: [['shortcuts', 'run', 'FormRec Focus On']],
        undo: { kind: 'fixed', commands: [['shortcuts', 'run', 'FormRec Focus Off']] },
      }],
      guidance: 'macOS gives apps no Focus switch, but Shortcuts can set one. Choose Set up Focus, and in the Shortcuts window make two shortcuts, FormRec Focus On and FormRec Focus Off, each with one Set Focus action (Do Not Disturb, turn on or off); FormRec runs them around a take. Or turn on Do Not Disturb in Control Center.',
      setup: { label: 'Set up Focus', command: ['open', 'shortcuts://create-shortcut'] },
    }
  }
  if (env.os === 'windows') {
    return {
      steps: [{
        what: 'notifications',
        read: regQuery(NOTIFY_SETTINGS, 'NOC_GLOBAL_SETTING_TOASTS_ENABLED'),
        wanted: { kind: 'regDword', value: 0 },
        set: [regSet(NOTIFY_SETTINGS, 'NOC_GLOBAL_SETTING_TOASTS_ENABLED', 0)],
        undo: { kind: 'reg', key: NOTIFY_SETTINGS, name: 'NOC_GLOBAL_SETTING_TOASTS_ENABLED' },
      }],
      guidance: 'FormRec turns the Notifications switch (Settings, System, Notifications) off for the take and back on after. If it cannot, turn on Do not disturb there, or from the notification center; Windows 11 can also turn it on by itself while you share your screen (Settings, System, Notifications, Turn on do not disturb automatically).',
      setup: { label: 'Open notification settings', command: ['cmd', '/C', 'start', '', 'ms-settings:notifications'] },
    }
  }
  if (env.desktop === 'gnome') {
    return {
      steps: [{
        what: 'notification banners',
        read: ['gsettings', 'get', 'org.gnome.desktop.notifications', 'show-banners'],
        wanted: { kind: 'differs', value: 'false' },
        set: [['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'false']],
        undo: { kind: 'fixed', commands: [['gsettings', 'set', 'org.gnome.desktop.notifications', 'show-banners', 'true']] },
      }],
      guidance: 'FormRec turns notification banners off for the take and back on after (GNOME, Settings, Notifications, Do Not Disturb is the same switch).',
    }
  }
  return {
    steps: [
      {
        what: 'notifications (held Inhibit)',
        read: ['python3', '-c', 'import gi'],
        wanted: { kind: 'hold' },
        set: [],
        undo: { kind: 'fixed', commands: [] },
        hold: ['python3', '-c', INHIBIT_SCRIPT],
      },
      {
        what: 'dunst',
        read: ['dunstctl', 'is-paused'],
        wanted: { kind: 'differs', value: 'true' },
        set: [['dunstctl', 'set-paused', 'true']],
        undo: { kind: 'fixed', commands: [['dunstctl', 'set-paused', 'false']] },
      },
    ],
    guidance: 'FormRec asks the notification daemon to hold notifications (the freedesktop Inhibit call, which KDE Plasma answers) for the take. If yours does not, turn on Do Not Disturb from the notification area.',
  }
}

/** The step's undo commands, given what its read printed before the change (undefined: the read failed). */
export function undoCommands(step: Step, prior: string | undefined): string[][] {
  const u = step.undo
  if (u.kind === 'fixed') return u.commands.map((c) => [...c])
  if (u.kind === 'reg') {
    const was = prior === undefined ? undefined : parseRegDword(prior, u.name)
    return [was === undefined ? regDelete(u.key, u.name) : regSet(u.key, u.name, was)]
  }
  const n = prior === undefined ? Number.NaN : Number.parseInt(prior.trim(), 10)
  return [Number.isInteger(n)
    ? ['xfconf-query', '-c', u.channel, '-p', u.prop, '-s', String(n)]
    : ['xfconf-query', '-c', u.channel, '-p', u.prop, '-r']]
}

/** Whether a step should run given what its read printed (undefined: the read failed, the setting is not there). */
export function runnable(step: Step, read: string | undefined): boolean {
  const w = step.wanted
  if (w.kind === 'hold') return read !== undefined
  if (read === undefined) return w.kind === 'differsOrUnset' || w.kind === 'regDword'
  if (w.kind === 'differs' || w.kind === 'differsOrUnset') return read.trim() !== w.value
  if (w.kind === 'listed') return read.split(/\r?\n/).some((l) => l.trim() === w.item)
  return parseRegDword(read, step.read[step.read.length - 1] ?? '') !== w.value
}

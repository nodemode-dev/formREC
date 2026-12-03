/**
 * The client's extension points. A feature module (web/src/features/<id>.ts) registers what it adds when it loads;
 * the views that own each place (the player, the library, the studio, Settings, the router) draw what is registered.
 * Registration happens at module load, before the first route is drawn, so every slot is filled in the view's first
 * frame: nothing is inserted into a live view later, and nothing moves (CLAUDE.md, zero layout shift).
 *
 * Rules for what a feature draws:
 * - build with h() from ../dom.js, never parse text as HTML;
 * - reserve the space it needs (fixed heights, aspect ratios), update text and attributes in place afterwards;
 * - style it in web/styles/<id>.css with tokens only, scoped under its own data attribute or class;
 * - find elements by data attributes, never by visible text;
 * - release what it holds when ctx.signal aborts (the view is leaving).
 */
import type { Recording } from '../api.js'

/** What the player gives a feature: the recording, its timeline, and where to draw over the picture. */
export interface PlayerContext {
  rec: Recording
  /** A demo shipped with the app: read only, never in the library; most features stay out of demos. */
  demo: boolean
  /** The URL of one of this recording's files (with the token, or the demo's path). */
  src(file: string): string
  /** The timeline, in ms from the start of the recording. */
  now(): number
  seek(ms: number): void
  play(): void
  pause(): void
  /** About four times a second while playing, and after every seek. */
  onTime(listener: (ms: number) => void): void
  /** The main picture (the lead track), or null for audio-only recordings. */
  video: HTMLVideoElement | null
  /** Every element that makes sound in this player (the lead video and each track), including ones not in the page. */
  media(): HTMLMediaElement[]
  /** The picture's box (position: relative; the recording's shape, else 16:9): overlays are absolutely positioned children of it. */
  stage: HTMLElement
  /** Aborted when the view is replaced. */
  signal: AbortSignal
  /** Ask the router to draw the player again (after a change that alters the recording). */
  reload(): void
}

export interface PlayerPanel {
  id: string
  /** The tab's label beside Chapters. */
  title: string
  order: number
  /** Shown in demos too (default false). */
  demo?: boolean
  /** Left out for recordings this returns false for (default: shown for every recording). */
  when?(ctx: PlayerContext): boolean
  render(ctx: PlayerContext): HTMLElement
}

/** A control in the player's header (Share, Edit, Download...). */
export interface PlayerAction {
  id: string
  order: number
  demo?: boolean
  render(ctx: PlayerContext): HTMLElement
}

/**
 * A button in the player's control bar under the picture (player-controls.ts), between the volume and the speed:
 * captions, say. One square button of the bar's size (class `rv-pc-btn`), drawn in the first frame.
 */
export interface PlayerControl {
  id: string
  order: number
  demo?: boolean
  render(ctx: PlayerContext): HTMLElement
}

/** Something drawn over the picture (captions, annotations, a call to action) or in the strip under it. */
export interface PlayerLayer {
  id: string
  order: number
  demo?: boolean
  /** 'stage': absolutely positioned over the picture; 'below': a block under the picture, before the tracks. */
  place: 'stage' | 'below'
  render(ctx: PlayerContext): HTMLElement | null
}

/** An action on one recording, offered on library cards (their menu) and in the player's More menu. */
export interface RecordingAction {
  id: string
  label: string
  order: number
  /** Hidden for recordings this returns false for. */
  when?(rec: Recording): boolean
  /** Library cards draw this in place of the plain item (a control that has parts of its own, like the export split). */
  row?(rec: Recording): HTMLElement
  run(rec: Recording): void | Promise<void>
}

/** A section of Settings: a tab in the rail and a page in the scrolling column. */
export interface SettingsSection {
  id: string
  title: string
  order: number
  /** Inline SVG markup is not allowed; give a function that builds the icon with ../view-kit.js icon() or h(). */
  icon?(): Element
  render(): HTMLElement
}

/** A view on its own route, for example #/edit/<id> or #/meetings. */
export interface ViewRoute {
  id: string
  /** Tested against the hash without the leading '#', for example /^\/edit\/([a-z0-9-]+)$/. */
  pattern: RegExp
  /** The centred title bar text and the status bar's view name. */
  title: string
  view(match: RegExpExecArray): Promise<HTMLElement> | HTMLElement
}

/** What the studio lets a feature take part in (the studio feature draws the studio and calls these). */
export interface StudioContext {
  mode: 'screen' | 'camera' | 'audio'
  signal: AbortSignal
  /** The take's recorded ms on the server's clock (paused time left out); undefined before a take exists. */
  takeMs?: () => number | undefined
}

/** What the studio runs for a screen the server records: TrackRecorder's start, pause, resume and stop. */
export interface NativeScreenRecorder {
  start(): void
  pause(): void
  resume(): void
  stop(): Promise<number>
}

export interface StudioPlugin {
  id: string
  order: number
  /** A panel in the studio's side column (sources, effects, notes...). */
  panel?(ctx: StudioContext): HTMLElement
  /** Change a captured camera stream before it is recorded and previewed (effects); return the stream to record. */
  camera?(stream: MediaStream, ctx: StudioContext): MediaStream | Promise<MediaStream>
  /** Change getDisplayMedia's options before the screen is asked for (the desktop feature's chosen display). */
  displayOptions?(options: Record<string, unknown>, ctx: StudioContext): Record<string, unknown>
  /** True when the server records the screen itself (the desktop feature's native display feed, R1-10): the studio then skips the browser's screen picker. */
  nativeScreen?(ctx: StudioContext): boolean
  /** The recorder for a take whose screen the server records: started, paused, resumed and stopped with the take like a TrackRecorder. */
  nativeRecorder?(ctx: StudioContext, sessionId: string): NativeScreenRecorder | undefined
  /** Change a captured screen stream before it is recorded (annotations drawn into it, blurred regions). */
  screen?(stream: MediaStream, ctx: StudioContext): MediaStream | Promise<MediaStream>
  /** Change a captured microphone stream (noise suppression). */
  mic?(stream: MediaStream, ctx: StudioContext): MediaStream | Promise<MediaStream>
  /** A fixed-size indicator at the end of the record bar's status line, in the view's first frame (live streaming). */
  recbar?(ctx: StudioContext): HTMLElement | null
  /** Draw over the studio's stage while recording (drawing tools, the teleprompter). */
  stage?(ctx: StudioContext, stage: HTMLElement): HTMLElement | null
  /** Recording lifecycle: started, paused, resumed, stopped, saved (with the saved recording's id). */
  onState?(state: 'recording' | 'paused' | 'stopped' | 'saved', ctx: StudioContext, savedId?: string): void
  /** Extra data saved with the take, written by the feature's own API after 'saved'. */
}

/** One argument a command takes (agents read these through formrec_window_commands, ../agent-bridge.ts). */
export interface CommandParam {
  type: 'string' | 'number' | 'boolean'
  /** The values allowed, when they are a fixed set (a function when the set is known only at run time). */
  enum?: readonly string[] | (() => readonly string[])
  optional?: boolean
  min?: number
  max?: number
  description?: string
}

/**
 * What a command does beyond the window, for the agent bridge's approval: 'read' changes nothing, 'change' (the
 * default) changes this window or library, 'destructive' removes something, 'external' sends or publishes outside this
 * computer, 'privacy' turns on the camera, the microphone or the screen. The last three ask the person every time an
 * agent runs them.
 */
export type CommandRisk = 'read' | 'change' | 'destructive' | 'external' | 'privacy'

/** A command anyone can run: menus, keyboard shortcuts, the desktop app's native menu (by id), agents (by id, with args). */
export interface Command {
  id: string
  label: string
  /** For example 'mod+shift+l' (mod is Cmd on a Mac, Ctrl elsewhere). Shown in menus; bound while no input has focus. */
  shortcut?: string
  /** The arguments it takes, checked before run; menus and shortcuts run it with none. */
  params?: Readonly<Record<string, CommandParam>>
  /** Default 'change'. A function when it depends on the arguments (a recording action's risk is the action's). */
  risk?: CommandRisk | ((args: Record<string, unknown>) => CommandRisk)
  /** Why it cannot run now (no studio open, no recording open), or undefined when it can. */
  unavailable?(): string | undefined
  /** May return a small JSON value for the agent that ran it. */
  run(args?: Record<string, unknown>): unknown
}

function registry<T extends { id: string; order?: number }>() {
  const items: T[] = []
  return {
    add(item: T): void {
      if (items.some((i) => i.id === item.id)) throw new Error(`registered twice: ${item.id}`)
      items.push(item)
      items.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    },
    all(): readonly T[] {
      return items
    },
  }
}

export const playerPanels = registry<PlayerPanel>()
export const playerActions = registry<PlayerAction>()
export const playerControls = registry<PlayerControl>()
export const playerLayers = registry<PlayerLayer>()
export const recordingActions = registry<RecordingAction>()
export const settingsSections = registry<SettingsSection>()
export const viewRoutes = registry<ViewRoute>()
export const studioPlugins = registry<StudioPlugin>()
export const commands = registry<Command>()

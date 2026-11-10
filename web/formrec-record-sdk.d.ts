/**
 * Types for formrec-record-sdk.js, the FormRec recorder SDK hosted on a relay (docs/recorder-sdk.md).
 * Save this file next to your code (or serve it from <relay>/sdk/formrec-record-sdk.d.ts); the script defines
 * window.FormRec, which the declaration below types.
 */
export type RecordKind = 'screen-camera' | 'screen' | 'camera'

/** The states lifecycle-update reports, in the order a recording normally moves through them. */
export type LifecycleState = 'opened' | 'permission' | 'recording' | 'paused' | 'uploading' | 'complete' | 'closed' | 'error'

/** A finished recording. shareUrl and embedUrl are on the relay; html is an iframe snippet for the embed. */
export interface FormRecVideo {
  id: string
  shareId: string
  title: string
  durationMs: number
  shareUrl: string
  embedUrl: string
  html: string
}

/** A JWT signed with the app's private key (RS256 or ES256), or a function that returns one (a fresh token per session). */
export type FormRecToken = string | (() => string | Promise<string>)

export interface SetupOptions {
  /** The public app id from Settings, Integrations, Recorder SDK apps. Safe to embed in a page. */
  appId: string
  /** The relay's address. Optional when the script is loaded from the relay. */
  publicBase?: string
  /** For apps with key-pair auth: the short JWT your server signs (iss = app id, aud = the relay's address, exp). */
  jwt?: FormRecToken
  /** Your own id for this visitor, used for guest limits; a random one is kept in localStorage otherwise. */
  guest?: string
}

export interface ButtonHooks {
  onStart?: () => void
  onCancel?: () => void
  onComplete?: (video: FormRecVideo) => void
  /** Setting this shows an Insert button on the recorder's last screen. */
  onInsertClicked?: (video: FormRecVideo) => void
  onLifecycleUpdate?: (state: LifecycleState) => void
  onError?: (error: Error) => void
}

export interface ButtonOptions {
  element: HTMLElement
  hooks?: ButtonHooks
  /** 'modal' (default) puts the recorder in an iframe over the page; 'popup' opens a small window. */
  display?: 'modal' | 'popup'
  /** The kind the recorder starts on. */
  kind?: RecordKind
  title?: string
}

export interface ButtonEvents {
  'recording-start': () => void
  cancel: () => void
  complete: (video: FormRecVideo) => void
  'insert-click': (video: FormRecVideo) => void
  'lifecycle-update': (state: LifecycleState) => void
  error: (error: Error) => void
}

export interface RecordButton {
  on<E extends keyof ButtonEvents>(event: E, listener: ButtonEvents[E]): void
  off<E extends keyof ButtonEvents>(event: E, listener: ButtonEvents[E]): void
  /** Open the recorder as if the element was clicked. */
  open(): void
  /** Close it; a recording in progress is cancelled. */
  close(): void
  /** Take the click handler off the element. */
  remove(): void
}

export interface RecorderOptions {
  kind?: RecordKind
  /** Record the microphone (default true). */
  microphone?: boolean
  /** Ask for the shared tab's or system's audio (default true; the browser decides whether it can). */
  tabAudio?: boolean
  title?: string
}

export interface RecorderEvents {
  'recording-start': () => void
  pause: () => void
  resume: () => void
  /** The recording was thrown away and a new one began. */
  restart: () => void
  cancel: () => void
  complete: (video: FormRecVideo) => void
  'lifecycle-update': (state: LifecycleState) => void
  error: (error: Error) => void
  /** Elapsed recording time in ms, about four times a second. */
  tick: (ms: number) => void
}

/** The Custom UI recorder: your page draws the controls and calls these. */
export interface Recorder {
  on<E extends keyof RecorderEvents>(event: E, listener: RecorderEvents[E]): void
  off<E extends keyof RecorderEvents>(event: E, listener: RecorderEvents[E]): void
  /** Ask the browser for the screen, camera and microphone, then record. Call it from a click. */
  start(): Promise<void>
  pause(): void
  resume(): void
  /** Finish, upload what is left and resolve with the recording. */
  stop(): Promise<FormRecVideo>
  /** Throw away what was recorded and start again with the same permissions. */
  restart(): Promise<void>
  /** Throw everything away. */
  cancel(): Promise<void>
  readonly state: 'idle' | 'starting' | 'recording' | 'paused' | 'uploading' | 'complete'
  elapsedMs(): number
}

export interface FormRecSdk {
  readonly app: { id: string; name: string; mode: 'standard' | 'custom' }
  /** Guest limits for this visitor, or null when there are none (or the visitor signed in with a token). */
  readonly limits: { guestCount: number; guestSeconds: number; remaining: number | null } | null
  /** True when the session was opened with a valid signed token. */
  readonly authed: boolean
  /** Whether this browser can record (MediaRecorder, screen capture, a secure page). */
  isSupported(): boolean
  /** Standard apps: make an element open the hosted recorder. */
  configureButton(options: ButtonOptions): RecordButton
  /** Custom UI apps: a recorder you drive yourself. */
  createRecorder(options?: RecorderOptions): Recorder
  on<E extends keyof ButtonEvents>(event: E, listener: ButtonEvents[E]): void
  off<E extends keyof ButtonEvents>(event: E, listener: ButtonEvents[E]): void
  /** Remove every button this SDK made. */
  destroy(): void
}

/** Errors the SDK throws carry a code: unsupported, permission, capture, network, wrong-mode, bad-origin, bad-token, token-required, guest-limit, too-long, unknown-app. */
export interface FormRecError extends Error {
  readonly code: string
  readonly status: number
}

export interface FormRecGlobal {
  readonly version: number
  setup(options: SetupOptions): Promise<FormRecSdk>
  isSupported(): boolean
}

declare global {
  interface Window {
    FormRec: FormRecGlobal
  }
  const FormRec: FormRecGlobal
}

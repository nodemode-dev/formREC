/**
 * The feature contract. Every capability FormRec grew beyond the 0.3.0 core (editing, transcripts, sharing, comments,
 * the library's folders, integrations and so on) is a feature module in src/features/<id>/index.ts that exports one
 * Feature. The app assembles them in src/features/index.ts; nothing else needs to know a feature exists.
 *
 * A feature may:
 * - answer /api routes behind the run's token (`routes`), in the same shape as studio-routes.ts;
 * - add per-recording files the media route may serve (`files`, a pattern checked against the bare file name);
 * - keep its own data: per recording in <data>/recordings/<id>/<featureId>.json (see store.ts), or in <data>/<featureId>/;
 * - start and stop background work with the app (`start`, `stop`), for example a listener on its own port;
 * - add MCP tools (`mcp`), registered on the stdio server next to the core formrec_* tools;
 * - react to library events (saved, removed) through ctx.events.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EventEmitter } from 'node:events'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Library } from '../store/library.js'
import type { Recording } from '../model/recording.js'
import type { WindowKey } from '../server/window-key.js'
import type { ConsentGate } from '../mcp/consent.js'

/** Returns true when it answered the request. `parts` is the path split on "/", starting with "api". */
export type FeatureRoutes = (req: IncomingMessage, res: ServerResponse, parts: string[], url: URL) => Promise<boolean>

/** What the library and the app announce. Payloads are plain values; listeners must not throw. */
export interface FeatureEvents {
  /** A recording.json was written (a new recording, or a new version of one). */
  saved: [recording: Recording]
  /** A recording's folder was removed. */
  removed: [id: string]
}

export type Events = EventEmitter<{ [K in keyof FeatureEvents]: FeatureEvents[K] }>

/**
 * What runs the app (`formrec serve`, src/serve.ts) lends it: closing this app completely and opening another data
 * folder on the same port (the live workspace switch, R4-22). Absent in tests and the MCP process.
 */
export interface AppHost {
  /** Closes the running app, opens the app for `dataDir` on the same port, resolves with its page address. */
  switchTo(dataDir: string): Promise<{ url: string }>
  /** A reason the app cannot be switched away from right now (a take in progress), else undefined. */
  blocker?(): Promise<string | undefined>
}

export interface FeatureContext {
  library: Library
  /** Present when `formrec serve` runs this app (the workspace switch is live); see AppHost. */
  host?: AppHost
  dataDir: string
  token: string
  /** The run's page key, for a feature that records through this app's own routes. The window key is never given to one. */
  pageKey: string
  events: Events
  /** The loopback port the main server listens on, once it listens (undefined before). */
  port(): number | undefined
  now(): Date
  /** The client folder (web/ in a checkout, dist/web when built), for features that serve their own pages. */
  webDir: string
  codebase?: { root: string; repoUrl?: string }
  /** The window key: routes that only the window may use (agent settings, the relay bridge's switch) check it. */
  window?: WindowKey
  /** Asks the person in the window before an outside agent's call that can change something (mcp/consent.ts). */
  consent?: ConsentGate
}

/**
 * What MCP tools get: the library, and a function for player links on the running server (see store/server-file.ts).
 * The base carries no run token; buildServer gives each `<base>#/f/<id>` in an answer that recording's player key.
 */
export interface FeatureMcpDeps {
  library: Library
  dataDir: string
  playerBase(): Promise<string | undefined>
}

export interface Feature {
  id: string
  routes?(ctx: FeatureContext): FeatureRoutes
  files?: RegExp
  start?(ctx: FeatureContext): Promise<void>
  stop?(): Promise<void>
  mcp?(server: McpServer, deps: FeatureMcpDeps): void
}

/** A feature that exists but does nothing yet: the stub each feature folder starts from. */
export function emptyFeature(id: string): Feature {
  return { id }
}

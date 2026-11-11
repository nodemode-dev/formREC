/**
 * The contract the integration apps implement (Slack, Google Workspace, Salesforce, HubSpot, Zendesk, Intercom,
 * GitHub, GitLab, Jira, Linear, form.md, Figma). Each app has two halves:
 * - apps/<id>/: what runs inside the other product (a Slack app manifest, an Apps Script add-on, a Lightning web
 *   component, a Figma plugin...), installed by the owner from that folder;
 * - src/apps/<id>.ts: the server half, an IntegrationApp listed in src/apps/index.ts. The public server (the relay,
 *   or the share listener while it is reachable from the internet) answers /apps/<id>/... with it, so the other
 *   product has an HTTPS address to call.
 * An app sees recordings only through AppContext: share links it may describe, never the library itself, and only
 * what the share's privacy allows (preview false means title and picture stay hidden).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { z } from 'zod'

export const APP_IDS = ['slack', 'google', 'salesforce', 'hubspot', 'zendesk', 'intercom', 'github', 'gitlab', 'jira', 'linear', 'formmd', 'figma'] as const
export type AppId = (typeof APP_IDS)[number]

/** What an app may show about one shared recording. */
export interface AppShareInfo {
  /** The share page, https://<public>/v/<shareId>. */
  url: string
  shareId: string
  /** The player for iframes, https://<public>/e/<shareId>. */
  embedUrl: string
  /** False when the share is protected and the workspace hides previews: show a plain link, no title or picture. */
  preview: boolean
  title: string
  summary: string
  durationMs: number
  width: number
  height: number
  posterUrl?: string
  gifUrl?: string
  /** The MP4 a product may play itself (Slack's video block, an email client), when the share allows downloads or plays without a gate. */
  videoUrl?: string
  ownerName?: string
  /** The recording's chapters, filled only when preview is true. */
  chapters?: { title: string; atMs: number }[]
  createdAt: string
}

/** Something that happened to a shared recording, for app notifications. */
export interface AppEvent {
  type: 'shared' | 'viewed' | 'commented' | 'reacted' | 'replied'
  shareId: string
  url: string
  title: string
  /** Who did it, as the share page knows them: a verified email, a name, or "Someone". */
  who: string
  /** The comment's text, the reaction, or the viewer's progress as "NN%" (viewed). */
  detail?: string
  atMs?: number
  ts: string
}

export interface AppField {
  key: string
  label: string
  /** Write-only in Settings: shown as set or not set, never read back. */
  secret?: boolean
  /** Settings shows a box of several lines (a PEM key, one token per line). */
  multiline?: boolean
  help?: string
  required?: boolean
}

export interface AppContext {
  /** The https origin the other product reaches this server at, without a trailing slash. */
  publicBase: string
  /** A FormRec link (/v/<id> or /e/<id>, any query) to what the app may show; undefined for other links or gone shares. */
  lookup(link: string): Promise<AppShareInfo | undefined>
  /** Recent shares an app may offer in a picker (listed or public shares, newest first). */
  recent(limit: number): Promise<AppShareInfo[]>
  /** The fields the owner saved for this app (secrets included); empty strings for unset fields. */
  config(appId: AppId): Promise<Record<string, string>>
  /** The app's own small JSON files (installations, tokens it was given, message ids). */
  readState<T>(appId: AppId, name: string, schema: z.ZodType<T>): Promise<T | undefined>
  writeState<T>(appId: AppId, name: string, schema: z.ZodType<T>, value: T): Promise<void>
  /** Subscribe to share and engage events, for notifications. Listeners must not throw. */
  on(listener: (event: AppEvent) => void): void
  /** Outgoing HTTP (tests replace it). */
  fetch: typeof fetch
  now(): Date
  log(appId: AppId, message: string): void
}

export interface IntegrationApp {
  id: AppId
  title: string
  /** One sentence for Settings: what installing the app gives a person. */
  description: string
  /** Where the other product's half lives, relative to the repository root, e.g. apps/slack. */
  folder: string
  fields: AppField[]
  /**
   * Answers /apps/<id>/...; parts are the path segments after the id. Returns true when it answered. Requests come
   * from the internet: verify every signature the other product sends before trusting a body.
   */
  handle?(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL, ctx: AppContext): Promise<boolean>
  /** Called once when the public server starts, to subscribe to events. */
  start?(ctx: AppContext): void
}

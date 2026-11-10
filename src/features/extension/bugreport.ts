/**
 * Bug report mode (Loom R2-37): what the browser extension keeps about the tab while it records with Bug report on
 * (extension/lib/bugreport.js captures it), saved per recording as the extension feature's sidecar
 * <data>/recordings/<id>/extension.json { bugReport }.
 *
 * Written only through the extension's scoped route POST /api/extension/x/recordings/:id/bugreport, by the browser that
 * started that take (gate.ts checks it); read by the owner's player panel (GET /api/extension/recordings/:id/bugreport),
 * by the ai feature's material (bug reports, the agent prompt) and so by the issues integrations makes from ai's text.
 *
 * The page is untrusted: every field is bounded, URLs lose their credentials and secret-looking query values again
 * here (the extension already did), and nothing in it is ever drawn as HTML.
 */
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { readSidecar, writeSidecar } from '../store.js'

export const SIDECAR = 'extension'

const SECRET_PARAM = /^(access_?token|token|auth|authorization|key|api_?key|apikey|code|password|passwd|pwd|secret|session|sessionid|sid|sig|signature|jwt|state|client_secret)$/i

/** The same redaction as the extension's redactUrl: no user:password, no secret-looking query values. */
export function redactUrl(raw: string): string {
  const text = raw.slice(0, 2000)
  let u: URL
  try {
    u = new URL(text)
  } catch {
    return text
  }
  u.username = ''
  u.password = ''
  for (const name of [...u.searchParams.keys()]) if (SECRET_PARAM.test(name)) u.searchParams.set(name, 'redacted')
  if (u.hash && /token|key|code|secret/i.test(u.hash)) u.hash = '#redacted'
  return u.toString()
}

const Url = z.string().max(4000).transform(redactUrl)
const Ms = z.number().int().min(0).max(24 * 3600 * 1000)
const Short = (n: number) => z.string().max(n * 2).transform((s) => s.slice(0, n))

export const ConsoleEntrySchema = z.object({
  atMs: Ms,
  level: z.enum(['error', 'warn', 'info', 'log', 'debug']),
  source: z.enum(['console', 'exception', 'rejection']).default('console'),
  text: Short(2000),
  url: Url.optional(),
  line: z.number().int().min(0).optional(),
  stack: Short(2000).optional(),
})

export const NetworkEntrySchema = z.object({
  atMs: Ms,
  kind: z.enum(['fetch', 'xhr', 'resource']),
  method: Short(12),
  url: Url,
  status: z.number().int().min(0).max(999),
  error: Short(300).optional(),
  durationMs: z.number().int().min(0).optional(),
})

export const DeviceSchema = z.object({
  userAgent: Short(400).optional(),
  browser: Short(200).optional(),
  platform: Short(60).optional(),
  mobile: z.boolean().optional(),
  language: Short(30).optional(),
  timezone: Short(60).optional(),
  screen: z.object({ width: z.number().int().min(0).max(100_000), height: z.number().int().min(0).max(100_000), pixelRatio: z.number().min(0).max(16) }).partial().optional(),
  viewport: z.object({ width: z.number().int().min(0).max(100_000), height: z.number().int().min(0).max(100_000) }).partial().optional(),
  cores: z.number().int().min(0).max(4096).optional(),
  memoryGb: z.number().min(0).max(4096).optional(),
  online: z.boolean().optional(),
})

export const BugReportSchema = z.object({
  version: z.literal(1),
  source: z.literal('extension'),
  startedAt: z.number(),
  /** Which paired browser sent it (set by the gate, never by the request). */
  browser: z.object({ id: z.string().max(80), name: z.string().max(120) }).optional(),
  device: DeviceSchema.default({}),
  page: z.object({ url: Url.optional(), title: Short(200).optional() }).default({}),
  console: z.array(ConsoleEntrySchema).max(1000).default([]),
  network: z.array(NetworkEntrySchema).max(1000).default([]),
  navigations: z.array(z.object({ atMs: Ms, url: Url })).max(200).default([]),
  truncated: z.boolean().default(false),
  savedAt: z.string().optional(),
})
export type BugReport = z.infer<typeof BugReportSchema>

export const ExtensionSidecarSchema = z.object({ bugReport: BugReportSchema.optional() }).passthrough()

export async function readBugReport(library: Library, recordingId: string): Promise<BugReport | undefined> {
  return (await readSidecar(library, recordingId, SIDECAR, ExtensionSidecarSchema).catch(() => undefined))?.bugReport
}

export async function writeBugReport(library: Library, recordingId: string, report: BugReport): Promise<BugReport> {
  const current = (await readSidecar(library, recordingId, SIDECAR, ExtensionSidecarSchema).catch(() => undefined)) ?? {}
  const saved = await writeSidecar(library, recordingId, SIDECAR, ExtensionSidecarSchema, { ...current, bugReport: report })
  return saved.bugReport!
}

/** Errors first: what a bug report leads with (console errors and exceptions, then failed requests), in time order. */
export function bugSummary(report: BugReport): { errors: number; warnings: number; failed: number } {
  return {
    errors: report.console.filter((c) => c.level === 'error').length,
    warnings: report.console.filter((c) => c.level === 'warn').length,
    failed: report.network.length,
  }
}

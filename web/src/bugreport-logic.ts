/**
 * Bug report mode's client logic, without the DOM: the shape the extension feature serves
 * (GET /api/extension/recordings/:id/bugreport, src/features/extension/bugreport.ts), the timeline marks, and the rows the
 * player's Bug report panel lists. Kept pure so tests can check it in node.
 */

export interface ConsoleEntry { atMs: number; level: 'error' | 'warn' | 'info' | 'log' | 'debug'; source: 'console' | 'exception' | 'rejection'; text: string; url?: string; line?: number; stack?: string }
export interface NetworkEntry { atMs: number; kind: 'fetch' | 'xhr' | 'resource'; method: string; url: string; status: number; error?: string; durationMs?: number }
export interface Device {
  userAgent?: string; browser?: string; platform?: string; mobile?: boolean; language?: string; timezone?: string
  screen?: { width?: number; height?: number; pixelRatio?: number }; viewport?: { width?: number; height?: number }
  cores?: number; memoryGb?: number; online?: boolean
}
export interface BugReport {
  version: 1; source: 'extension'; startedAt: number
  browser?: { id: string; name: string }
  device: Device; page: { url?: string; title?: string }
  console: ConsoleEntry[]; network: NetworkEntry[]; navigations: { atMs: number; url: string }[]
  truncated: boolean; savedAt?: string
}

export type RowKind = 'error' | 'warn' | 'request' | 'info' | 'nav'
export interface Row { atMs: number; kind: RowKind; title: string; detail: string }

/** Every entry as one row, in time order; errors before others at the same moment. */
export function rows(report: BugReport, filter: 'problems' | 'all' = 'problems'): Row[] {
  const out: Row[] = []
  for (const c of report.console) {
    const kind: RowKind = c.level === 'error' ? 'error' : c.level === 'warn' ? 'warn' : 'info'
    if (filter === 'problems' && kind === 'info') continue
    const where = c.url ? `${c.url}${c.line ? `:${c.line}` : ''}` : ''
    out.push({ atMs: c.atMs, kind, title: c.text || (c.source === 'rejection' ? 'Unhandled rejection' : 'Error'), detail: [c.source !== 'console' ? (c.source === 'exception' ? 'uncaught exception' : 'unhandled rejection') : `console.${c.level}`, where].filter(Boolean).join(' ') })
  }
  for (const n of report.network) {
    out.push({ atMs: n.atMs, kind: 'request', title: `${n.method} ${n.url}`, detail: `${n.status === 0 ? 'failed' : n.status}${n.error ? `: ${n.error}` : ''}${n.durationMs !== undefined ? `, ${n.durationMs} ms` : ''} (${n.kind})` })
  }
  if (filter === 'all') for (const v of report.navigations) out.push({ atMs: v.atMs, kind: 'nav', title: v.url, detail: 'page loaded' })
  const rank: Record<RowKind, number> = { error: 0, request: 1, warn: 2, info: 3, nav: 4 }
  return out.sort((a, b) => a.atMs - b.atMs || rank[a.kind] - rank[b.kind])
}

/** Where a moment sits on the panel's timeline strip, as a percentage of the recording (clamped). */
export function markAt(atMs: number, durationMs: number): number {
  if (!(durationMs > 0)) return 0
  return Math.round(Math.min(100, Math.max(0, (atMs / durationMs) * 100)) * 100) / 100
}

/** The device line for the panel's head: "Chrome 131 on macOS, 1440x900 at 2x, en-GB, Europe/London". */
export function deviceLine(d: Device): string {
  const parts: string[] = []
  const browser = d.browser || (d.userAgent ? d.userAgent.slice(0, 80) : '')
  if (browser) parts.push(`${browser}${d.platform ? ` on ${d.platform}` : ''}`)
  else if (d.platform) parts.push(d.platform)
  if (d.viewport?.width && d.viewport.height) parts.push(`viewport ${d.viewport.width}x${d.viewport.height}`)
  if (d.screen?.width && d.screen.height) parts.push(`screen ${d.screen.width}x${d.screen.height}${d.screen.pixelRatio ? ` at ${d.screen.pixelRatio}x` : ''}`)
  if (d.language) parts.push(d.language)
  if (d.timezone) parts.push(d.timezone)
  if (d.online === false) parts.push('offline')
  return parts.join(', ') || 'No device details'
}

export function counts(report: BugReport): { errors: number; warnings: number; failed: number } {
  return {
    errors: report.console.filter((c) => c.level === 'error').length,
    warnings: report.console.filter((c) => c.level === 'warn').length,
    failed: report.network.length,
  }
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

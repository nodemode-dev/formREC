/**
 * The bug report the browser extension kept with a tab recording (Bug report mode, src/features/extension/bugreport.ts),
 * as the lines the ai feature's outputs carry: the issue drafts (issue-jira, issue-linear, issue-github, which the
 * integrations feature sends as the issue body), the agent prompt, and the material a model or an agent reads.
 */
import type { BugReport } from '../extension/bugreport.js'
import { clock } from './material.js'
import { codeLines, type BugCode } from './bugcode.js'

export type { BugReport, BugCode }

const MAX_LINES = 15

function cut(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 3)}...` : one
}

export function environmentLine(report: BugReport): string {
  const d = report.device
  const parts = [
    d.browser || d.userAgent,
    d.platform && `on ${d.platform}`,
    d.viewport?.width && d.viewport.height ? `viewport ${d.viewport.width}x${d.viewport.height}` : '',
    d.screen?.width && d.screen.height ? `screen ${d.screen.width}x${d.screen.height}${d.screen.pixelRatio ? ` at ${d.screen.pixelRatio}x` : ''}` : '',
    d.language, d.timezone, d.online === false ? 'offline' : '',
  ].filter(Boolean)
  return parts.join(', ') || 'not recorded'
}

export function consoleErrorLines(report: BugReport, max = MAX_LINES): string[] {
  const errors = report.console.filter((c) => c.level === 'error')
  const label = (c: BugReport['console'][number]): string => {
    if (c.source === 'console') return 'console.error: '
    const name = c.source === 'exception' ? 'Uncaught' : 'Unhandled rejection'
    return c.text.startsWith(name) ? '' : `${name}: `
  }
  const lines = errors.slice(0, max).map((c) => `[${clock(c.atMs)}] ${label(c)}${cut(c.text, 300)}${c.url ? ` (${c.url}${c.line ? `:${c.line}` : ''})` : ''}`)
  if (errors.length > max) lines.push(`... and ${errors.length - max} more`)
  return lines
}

export function failedRequestLines(report: BugReport, max = MAX_LINES): string[] {
  const lines = report.network.slice(0, max).map((n) => `[${clock(n.atMs)}] ${n.method} ${cut(n.url, 300)}: ${n.status === 0 ? `failed${n.error ? ` (${cut(n.error, 120)})` : ''}` : n.status}`)
  if (report.network.length > max) lines.push(`... and ${report.network.length - max} more`)
  return lines
}

/** The sections a bug report draft gets, in Markdown ("**Console errors**" and so on). Empty when there is no report. */
export function issueSections(report: BugReport | undefined, markdownHeading: (title: string) => string, code?: BugCode): string[] {
  if (!report) return []
  const errors = consoleErrorLines(report)
  const failed = failedRequestLines(report)
  const warnings = report.console.filter((c) => c.level === 'warn').length
  return [
    markdownHeading('Environment'), environmentLine(report), ...(report.page.url ? [`Page: ${report.page.url}`] : []), '',
    markdownHeading('Console errors'), ...(errors.length > 0 ? errors.map((l) => `- ${l}`) : ['- None seen']), ...(warnings > 0 ? [`- (${warnings} warnings, in the recording's Bug report panel)`] : []), '',
    markdownHeading('Failed requests'), ...(failed.length > 0 ? failed.map((l) => `- ${l}`) : ['- None seen']), '',
    ...codeLines(code, markdownHeading),
    `_Console, requests and device captured by the FormREC browser extension during the recording${report.truncated ? '; some lines were dropped to keep it small' : ''}._`, '',
  ]
}

/** The block materialText adds for a model or an agent. */
export function materialLines(report: BugReport | undefined, code?: BugCode): string[] {
  if (!report) return []
  return [
    '', 'Bug report (captured by the browser extension while recording; times are on the recording\'s timeline):',
    `Environment: ${environmentLine(report)}`,
    ...(report.page.url ? [`Page: ${report.page.url}`] : []),
    'Console errors:', ...(consoleErrorLines(report, 40).map((l) => `  ${l}`)), ...(report.console.some((c) => c.level === 'error') ? [] : ['  none']),
    'Failed requests:', ...(failedRequestLines(report, 40).map((l) => `  ${l}`)), ...(report.network.length > 0 ? [] : ['  none']),
    ...(code ? ['Code in the operator\'s codebase (stack frames and the failing step mapped to files; nothing outside the codebase is read):', ...codeLines(code, (t) => `${t}:`).slice(1, -1).map((l) => `  ${l}`)] : []),
  ]
}

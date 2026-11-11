/**
 * The browser extension feature (extension/ at the top of the repository: a Manifest V3 extension for Chrome and Edge).
 *
 * Settings' routes, behind the run's main token like every /api route:
 *   POST   /api/extension/code            a one-time pairing code { code, pairing: "<port>-ABCD-EFGH", expiresAt }
 *   GET    /api/extension/browsers        the paired browsers (never their tokens)
 *   DELETE /api/extension/browsers/:id    revoke one: its token stops working at once
 *   GET    /api/extension/recordings/:id/bugreport   { bugReport | null, summary, code }: the take's console, failed requests and device (Bug report mode), and code: the stack frames and the failing step mapped to the codebase (ai/bugcode.ts) or null
 *   DELETE /api/extension/recordings/:id/bugreport   forget it (the recording stays)
 *
 * The extension's own routes (/api/extension/pair and /api/extension/x/...) are answered by gate.ts, which the app
 * runs before the main token check (see the integration note in docs/parity/extension.md).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Feature, FeatureContext } from '../types.js'
import { browsersFor } from './gate.js'
import { ExtensionSidecarSchema, SIDECAR, bugSummary, readBugReport } from './bugreport.js'
import { readSidecar, writeSidecar } from '../store.js'
import { allowedRoots } from '../../anchors/codebase.js'
import { mapBugReport } from '../ai/bugcode.js'

export { extensionGate } from './gate.js'

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}

function routes(ctx: FeatureContext) {
  return async (req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> => {
    if (parts[1] !== 'extension') return false
    const [, , kind, id] = parts
    const method = req.method ?? 'GET'
    const browsers = browsersFor(ctx.dataDir)
    if (kind === 'code' && parts.length === 3 && method === 'POST') {
      const { code, expiresAt } = browsers.newCode()
      const port = ctx.port() ?? 0
      send(res, 201, { code, expiresAt, port, pairing: `${port}-${code.slice(0, 4)}-${code.slice(4)}` })
      return true
    }
    if (kind === 'browsers' && parts.length === 3 && method === 'GET') {
      send(res, 200, { browsers: await browsers.list() })
      return true
    }
    if (kind === 'recordings' && id && parts[4] === 'bugreport' && parts.length === 5 && (method === 'GET' || method === 'DELETE')) {
      if (!(await ctx.library.get(id).catch(() => undefined))) {
        send(res, 404, { error: 'no such recording' })
        return true
      }
      if (method === 'DELETE') {
        const current = (await readSidecar(ctx.library, id, SIDECAR, ExtensionSidecarSchema).catch(() => undefined)) ?? {}
        const { bugReport: _dropped, ...rest } = current
        await writeSidecar(ctx.library, id, SIDECAR, ExtensionSidecarSchema, rest)
        send(res, 200, { removed: Boolean(_dropped) })
        return true
      }
      const report = await readBugReport(ctx.library, id)
      // The stack frames and the failing step mapped to the operator's codebase, when there is one (ai/bugcode.ts).
      const rec = report ? await ctx.library.get(id).catch(() => undefined) : undefined
      const code = report && rec ? await mapBugReport(report, rec, ctx.codebase ? [ctx.codebase.root] : allowedRoots([])).catch(() => undefined) : undefined
      send(res, 200, report ? { bugReport: report, summary: bugSummary(report), code: code ?? null } : { bugReport: null })
      return true
    }
    if (kind === 'browsers' && id && parts.length === 4 && method === 'DELETE') {
      const revoked = await browsers.revoke(id)
      send(res, revoked ? 200 : 404, { revoked })
      return true
    }
    return false
  }
}

export const feature: Feature = { id: 'extension', routes }

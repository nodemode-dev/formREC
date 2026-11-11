/** A local fake of the services FormRec calls (Slack, Teams, Jira, Linear, GitHub, form.md, Confluence, webhooks, calendars). */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Seen {
  method: string
  path: string
  headers: http.IncomingHttpHeaders
  body: string
  json: unknown
}

export type Answer = { status?: number; json?: unknown; text?: string; type?: string }

export interface Fake {
  base: string
  seen: Seen[]
  /** Answers by "METHOD /path" (path without the query); a function may count calls. A queue answers in turn. */
  on(route: string, answer: Answer | Answer[] | ((s: Seen) => Answer)): void
  close(): Promise<void>
}

export async function fakeServices(): Promise<Fake> {
  const seen: Seen[] = []
  const routes = new Map<string, Answer | Answer[] | ((s: Seen) => Answer)>()
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      let json: unknown
      try { json = body ? JSON.parse(body) : undefined } catch { json = undefined }
      const pathOnly = (req.url ?? '/').split('?')[0]!
      const s: Seen = { method: req.method ?? 'GET', path: req.url ?? '/', headers: req.headers, body, json }
      seen.push(s)
      const r = routes.get(`${s.method} ${pathOnly}`)
      const answer: Answer = typeof r === 'function' ? r(s) : Array.isArray(r) ? (r.length > 1 ? r.shift()! : r[0] ?? { status: 404 }) : r ?? { status: 404, json: { message: 'no fake route' } }
      res.writeHead(answer.status ?? 200, { 'Content-Type': answer.type ?? (answer.text !== undefined ? 'text/plain' : 'application/json') })
      res.end(answer.text ?? (answer.json === undefined ? '' : JSON.stringify(answer.json)))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    on: (route, answer) => { routes.set(route, answer) },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }),
  }
}

import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { hostAllowed } from '../server/http.js'
import type { Terminals } from './terminals.js'

export const TICKET_MS = 60_000
export const MAX_SOCKETS = 24
export const MAX_BUFFERED = 4 * 1024 * 1024
const STREAM = /^\/api\/terminal\/([A-Za-z0-9_-]{1,40})\/stream$/
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', 'tauri.localhost'])
const EXIT = Buffer.from(JSON.stringify({ type: 'exit' }))

export function originAllowed(origin: string | undefined): boolean {
  if (origin === undefined) return true
  try {
    const u = new URL(origin)
    if (u.protocol === 'tauri:') return u.hostname === 'localhost'
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.has(u.hostname)
  } catch {
    return false
  }
}

export class Tickets {
  private readonly open = new Map<string, number>()

  issue(): string {
    const now = Date.now()
    for (const [t, until] of this.open) if (until <= now) this.open.delete(t)
    const ticket = randomBytes(24).toString('base64url')
    this.open.set(ticket, now + TICKET_MS)
    return ticket
  }

  spend(ticket: string | null): boolean {
    if (!ticket) return false
    const until = this.open.get(ticket)
    this.open.delete(ticket)
    return until !== undefined && until > Date.now()
  }
}

export class TerminalSockets {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  private count = 0

  constructor(private readonly terminals: Terminals, private readonly tickets: Tickets) {}

  owns(req: IncomingMessage): boolean {
    return STREAM.test(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const id = STREAM.exec(url.pathname)?.[1]
    const refuse = (status: number, text: string): void => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    if (!id) return refuse(404, 'Not Found')
    if (!hostAllowed(req.headers.host) || !originAllowed(req.headers.origin)) return refuse(403, 'Forbidden')
    if (!this.tickets.spend(url.searchParams.get('ticket'))) return refuse(401, 'Unauthorized')
    if (this.count >= MAX_SOCKETS) return refuse(429, 'Too Many Requests')
    const session = this.terminals.get(id)
    if (!session) return refuse(404, 'Not Found')
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, id))
  }

  private attach(ws: WebSocket, id: string): void {
    const session = this.terminals.get(id)
    if (!session) {
      ws.close(4404)
      return
    }
    this.count += 1
    const send = (data: string | Buffer, binary: boolean): void => {
      if (ws.readyState !== ws.OPEN || ws.bufferedAmount > MAX_BUFFERED) return
      ws.send(data, { binary })
    }
    const listener = {
      data: (text: string) => send(text, false),
      exit: () => {
        send(EXIT, true)
        if (!this.terminals.get(id)) ws.close(1000)
      },
    }
    session.listeners.add(listener)
    send(session.scrollback(), false)
    if (!session.alive) send(EXIT, true)
    ws.on('message', (raw: RawData, binary: boolean) => {
      if (binary) return
      let msg: unknown
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object') return
      const m = msg as { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown }
      if (m.type === 'input' && typeof m.data === 'string') session.write(m.data)
      else if (m.type === 'resize' && Number.isFinite(Number(m.cols)) && Number.isFinite(Number(m.rows))) session.resize(Number(m.cols), Number(m.rows))
    })
    ws.on('close', () => {
      this.count = Math.max(0, this.count - 1)
      session.listeners.delete(listener)
    })
    ws.on('error', () => ws.terminate())
  }

  close(): void {
    for (const ws of this.wss.clients) ws.terminate()
    this.wss.close()
  }
}

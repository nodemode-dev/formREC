/**
 * Test helpers for the mail tests: a real SMTP server on node:net / node:tls (implicit TLS, STARTTLS, AUTH PLAIN, LOGIN
 * and XOAUTH2, dot-unstuffing, the replies RFC 5321 gives), and a small MIME reader to check what arrived.
 */
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Received {
  from: string
  to: string[]
  /** What the server saw between DATA and the terminating dot, dot-stuffing still in place. */
  wire: string
  /** The message after removing dot-stuffing. */
  raw: string
  auth?: { method: string; user: string; secret: string }
  secure: boolean
}

export interface SmtpServerOptions {
  mode: 'plain' | 'tls' | 'starttls'
  cert?: { key: string; cert: string }
  authMethods?: string[]
  user?: string
  password?: string
  token?: string
  /** Do not offer STARTTLS even in starttls mode. */
  noStarttls?: boolean
  rejectRcpt?: string
  /** Answer the greeting this late (ms), to test timeouts. */
  silent?: boolean
  size?: number
}

export interface SmtpServer {
  port: number
  messages: Received[]
  commands: string[]
  close(): Promise<void>
}

export async function startSmtp(opts: SmtpServerOptions): Promise<SmtpServer> {
  const messages: Received[] = []
  const commands: string[] = []
  const sockets = new Set<net.Socket>()
  const onConnection = (initial: net.Socket) => {
    sockets.add(initial)
    initial.on('close', () => sockets.delete(initial))
    initial.on('error', () => undefined)
    let socket: net.Socket = initial
    let secure = opts.mode === 'tls'
    let buffer = ''
    let from = ''
    let to: string[] = []
    let data: string[] | undefined
    let auth: Received['auth']
    let step: { kind: 'login-user' | 'login-pass' | 'xoauth2-error'; user?: string } | undefined
    const say = (line: string) => socket.write(`${line}\r\n`)
    const methods = opts.authMethods ?? []
    const ehlo = () => {
      const lines = ['localhost greets you', ...(opts.mode === 'starttls' && !secure && !opts.noStarttls ? ['STARTTLS'] : []), ...(methods.length ? [`AUTH ${methods.join(' ')}`] : []), '8BITMIME', ...(opts.size ? [`SIZE ${opts.size}`] : [])]
      lines.forEach((l, i) => say(`250${i === lines.length - 1 ? ' ' : '-'}${l}`))
    }
    const finishAuth = (method: string, user: string, secret: string) => {
      const ok = method === 'XOAUTH2' ? secret === opts.token : user === opts.user && secret === opts.password
      if (ok) {
        auth = { method, user, secret }
        say('235 2.7.0 Authentication successful')
      } else if (method === 'XOAUTH2') {
        step = { kind: 'xoauth2-error' }
        say(`334 ${Buffer.from('{"status":"401","schemes":"Bearer","scope":"https://mail.google.com/"}').toString('base64')}`)
      } else {
        say('535 5.7.8 Authentication credentials invalid')
      }
    }
    const line = (text: string) => {
      if (data) {
        if (text === '.') {
          const wire = data.join('\r\n') + '\r\n'
          const raw = data.map((l) => (l.startsWith('..') ? l.slice(1) : l)).join('\r\n') + '\r\n'
          messages.push({ from, to, wire, raw, auth, secure })
          data = undefined
          from = ''
          to = []
          say('250 2.0.0 Ok: queued as TEST123')
        } else {
          data.push(text)
        }
        return
      }
      if (step) {
        const s = step
        step = undefined
        if (s.kind === 'xoauth2-error') return say('535 5.7.8 Username and Password not accepted')
        const decoded = Buffer.from(text, 'base64').toString('utf8')
        if (s.kind === 'login-user') {
          step = { kind: 'login-pass', user: decoded }
          return say(`334 ${Buffer.from('Password:').toString('base64')}`)
        }
        return finishAuth('LOGIN', s.user ?? '', decoded)
      }
      commands.push(/^AUTH /i.test(text) ? text.split(' ').slice(0, 2).join(' ') : text)
      const [verb = '', ...rest] = text.split(' ')
      switch (verb.toUpperCase()) {
        case 'EHLO': return ehlo()
        case 'STARTTLS': {
          say('220 2.0.0 Ready to start TLS')
          const plain = socket
          plain.removeAllListeners('data')
          const secureSocket = new tls.TLSSocket(plain, { isServer: true, key: opts.cert!.key, cert: opts.cert!.cert })
          sockets.add(secureSocket)
          secureSocket.on('error', () => undefined)
          socket = secureSocket
          secure = true
          buffer = ''
          secureSocket.on('data', (c: Buffer) => feed(c.toString('latin1')))
          return
        }
        case 'AUTH': {
          const method = (rest[0] ?? '').toUpperCase()
          if (!methods.includes(method)) return say('504 5.5.4 Unrecognized authentication type')
          if (method === 'PLAIN') {
            const [, user = '', secret = ''] = Buffer.from(rest[1] ?? '', 'base64').toString('utf8').split('\u0000')
            return finishAuth('PLAIN', user, secret)
          }
          if (method === 'XOAUTH2') {
            const m = /^user=(.*)\u0001auth=Bearer (.*)\u0001\u0001$/.exec(Buffer.from(rest[1] ?? '', 'base64').toString('utf8'))
            return finishAuth('XOAUTH2', m?.[1] ?? '', m?.[2] ?? '')
          }
          step = { kind: 'login-user' }
          return say(`334 ${Buffer.from('Username:').toString('base64')}`)
        }
        case 'MAIL': {
          if (methods.length && !auth) return say('530 5.7.0 Authentication required')
          from = /<([^>]*)>/.exec(rest.join(' '))?.[1] ?? ''
          return say('250 2.1.0 Ok')
        }
        case 'RCPT': {
          const rcpt = /<([^>]*)>/.exec(rest.join(' '))?.[1] ?? ''
          if (opts.rejectRcpt && rcpt === opts.rejectRcpt) return say('550 5.1.1 No such user here')
          to.push(rcpt)
          return say('250 2.1.5 Ok')
        }
        case 'DATA':
          data = []
          return say('354 End data with <CR><LF>.<CR><LF>')
        case 'QUIT':
          say('221 2.0.0 Bye')
          return void socket.end()
        default:
          return say('500 5.5.2 Error: command not recognized')
      }
    }
    const feed = (chunk: string) => {
      buffer += chunk
      for (;;) {
        const at = buffer.indexOf('\r\n')
        if (at < 0) break
        const l = buffer.slice(0, at)
        buffer = buffer.slice(at + 2)
        line(l)
      }
    }
    initial.on('data', (c: Buffer) => { if (socket === initial) feed(c.toString('latin1')) })
    if (!opts.silent) say('220 localhost ESMTP test server')
  }
  const server = opts.mode === 'tls'
    ? tls.createServer({ key: opts.cert!.key, cert: opts.cert!.cert }, onConnection)
    : net.createServer(onConnection)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return {
    port, messages, commands,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}

// --- reading what arrived ---

export interface MimePart {
  headers: Record<string, string>
  type: string
  body: Buffer
  parts: MimePart[]
}

function unfold(head: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of head.replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const at = line.indexOf(':')
    if (at > 0) out[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim()
  }
  return out
}

export function decodeQp(text: string): Buffer {
  const joined = text.replace(/=\r\n/g, '')
  const bytes: number[] = []
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === '=' && /^[0-9A-F]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(joined.charCodeAt(i))
    }
  }
  return Buffer.from(bytes)
}

export function parseMime(raw: string): MimePart {
  const at = raw.indexOf('\r\n\r\n')
  const headers = unfold(raw.slice(0, at))
  const rest = raw.slice(at + 4)
  const type = (headers['content-type'] ?? 'text/plain').split(';')[0]!.trim().toLowerCase()
  if (type.startsWith('multipart/')) {
    const boundary = /boundary="([^"]+)"/.exec(headers['content-type'] ?? '')![1]!
    const chunks = rest.split(`--${boundary}`).slice(1)
    const parts = chunks.filter((c) => !c.startsWith('--')).map((c) => parseMime(c.replace(/^\r\n/, '').replace(/\r\n$/, '')))
    return { headers, type, body: Buffer.alloc(0), parts }
  }
  const enc = (headers['content-transfer-encoding'] ?? '7bit').toLowerCase()
  const body = enc === 'base64' ? Buffer.from(rest.replace(/\s+/g, ''), 'base64') : enc === 'quoted-printable' ? decodeQp(rest) : Buffer.from(rest, 'latin1')
  return { headers, type, body, parts: [] }
}

export function find(part: MimePart, type: string): MimePart | undefined {
  if (part.type === type) return part
  for (const p of part.parts) {
    const hit = find(p, type)
    if (hit) return hit
  }
  return undefined
}

/** Decode an RFC 2047 header (B encoding only, which is what mail.ts writes). */
export function decodeWords(value: string): string {
  return value.replace(/=\?UTF-8\?B\?([^?]+)\?=\s*/gi, (_m, b: string) => Buffer.from(b, 'base64').toString('utf8'))
}

// --- a fake HTTP service ---

export interface Hit { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

export interface FakeHttp {
  base: string
  hits: Hit[]
  /** Answer for the next matching "METHOD /path" (and later ones until replaced). */
  on(route: string, reply: (hit: Hit) => { status?: number; json?: unknown }): void
  close(): Promise<void>
}

export async function fakeHttp(): Promise<FakeHttp> {
  const hits: Hit[] = []
  const routes = new Map<string, (hit: Hit) => { status?: number; json?: unknown }>()
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const hit: Hit = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }
      hits.push(hit)
      const route = routes.get(`${hit.method} ${hit.url.split('?')[0]}`)
      const answer = route ? route(hit) : { status: 404, json: { error: 'no route' } }
      res.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json' }).end(answer.json === undefined ? '' : JSON.stringify(answer.json))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    on: (route, reply) => void routes.set(route, reply),
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}

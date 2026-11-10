/**
 * A small SMTP client on node:net and node:tls (RFC 5321, with RFC 3207 STARTTLS, RFC 4954 AUTH, RFC 8314 implicit
 * TLS). One message per connection.
 *
 *   security 'tls'       implicit TLS from the first byte (port 465)
 *            'starttls'  plain greeting, then STARTTLS (port 587); a server that does not offer it is refused
 *            'none'      no encryption, only to this computer (a local test server); never with a password
 *   certificates         always verified against the system authorities (and `ca` when given), against the host name
 *   AUTH                 PLAIN (RFC 4616), LOGIN, XOAUTH2 (Google's SASL mechanism, also Microsoft's); 'auto' prefers
 *                        XOAUTH2 when a token is given, then PLAIN, then LOGIN; credentials never go in the clear
 *   DATA                 dot-stuffed (RFC 5321 4.5.2) and ended with <CRLF>.<CRLF>
 *   limits               every read has a deadline; replies are capped; a reply line over 8 KB is a failure
 * Errors carry the server's reply text and never the password or token.
 */
import net from 'node:net'
import tls from 'node:tls'
import { addressOf } from './mime.js'

export type SmtpSecurity = 'tls' | 'starttls' | 'none'

export interface SmtpCredentials {
  user: string
  password?: string
  /** An OAuth 2.0 access token for XOAUTH2. */
  accessToken?: string
  method?: 'auto' | 'plain' | 'login' | 'xoauth2'
}

export interface SmtpOptions {
  host: string
  port: number
  security: SmtpSecurity
  auth?: SmtpCredentials
  /** Extra certificate authority (PEM) to trust. */
  ca?: string
  /** What to call ourselves in EHLO. */
  hostname?: string
  /** A deadline for connecting and for each reply, in ms (default 30 s); DATA gets twice. */
  timeoutMs?: number
}

export interface SmtpEnvelope {
  from: string
  to: string[]
  data: Buffer
}

export class SmtpError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message)
  }
}

interface Reply {
  code: number
  lines: string[]
}

const MAX_REPLY_LINE = 8192
const MAX_REPLY_LINES = 200

/** Reads replies off a socket, one at a time, with a deadline for each. */
class Wire {
  private buffer = ''
  private waiting: { resolve(r: Reply): void; reject(e: Error): void; timer: NodeJS.Timeout } | undefined
  private lines: string[] = []
  private failure: Error | undefined
  private ready: Reply[] = []

  constructor(public socket: net.Socket, private readonly timeoutMs: number) {
    this.attach(socket)
  }

  attach(socket: net.Socket): void {
    this.socket = socket
    // Anything the server sent before the handshake is not trusted after it (STARTTLS response injection).
    this.buffer = ''
    this.lines = []
    this.ready = []
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => this.onData(chunk))
    socket.on('error', (e: Error) => this.fail(new SmtpError(`connection failed: ${e.message}`)))
    socket.on('close', () => this.fail(new SmtpError('the server closed the connection')))
  }

  private fail(error: Error): void {
    this.failure ??= error
    if (this.waiting) {
      clearTimeout(this.waiting.timer)
      const w = this.waiting
      this.waiting = undefined
      w.reject(this.failure)
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const at = this.buffer.indexOf('\n')
      if (at < 0) break
      const line = this.buffer.slice(0, at).replace(/\r$/, '')
      this.buffer = this.buffer.slice(at + 1)
      this.lines.push(line)
      const m = /^(\d{3})([ -])/.exec(line)
      if (!m) {
        this.fail(new SmtpError(`not an SMTP reply: ${line.slice(0, 60)}`))
        return
      }
      if (m[2] === ' ') {
        this.deliver({ code: Number(m[1]), lines: this.lines })
        this.lines = []
      } else if (this.lines.length > MAX_REPLY_LINES) {
        this.fail(new SmtpError('the server sent too long a reply'))
        return
      }
    }
    if (this.buffer.length > MAX_REPLY_LINE) this.fail(new SmtpError('the server sent too long a reply line'))
  }

  private deliver(reply: Reply): void {
    if (this.waiting) {
      clearTimeout(this.waiting.timer)
      const w = this.waiting
      this.waiting = undefined
      w.resolve(reply)
    } else {
      this.ready.push(reply)
    }
  }

  read(timeoutMs = this.timeoutMs): Promise<Reply> {
    const queued = this.ready.shift()
    if (queued) return Promise.resolve(queued)
    if (this.failure) return Promise.reject(this.failure)
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = undefined
        reject(new SmtpError(`no answer from the server in ${Math.round(timeoutMs / 1000)} s`))
      }, timeoutMs)
      this.waiting = { resolve, reject, timer }
    })
  }

  write(text: string | Buffer): void {
    this.socket.write(text)
  }

  /** Send a command and read its reply; accept only the listed first digits or codes. */
  async command(line: string, ok: number[], timeoutMs?: number): Promise<Reply> {
    this.write(`${line}\r\n`)
    return this.expect(await this.read(timeoutMs), ok, line)
  }

  expect(reply: Reply, ok: number[], what: string): Reply {
    if (!ok.includes(reply.code)) {
      const verb = /^(AUTH|MAIL|RCPT|DATA|STARTTLS|EHLO|QUIT)/i.exec(what)?.[1]?.toUpperCase() ?? 'the server'
      throw new SmtpError(`${verb} was refused: ${reply.lines.join(' ').replace(/^\d{3}[ -]/, '').slice(0, 300)}`, reply.code)
    }
    return reply
  }

  /** Whether more replies are already waiting (a server that talks out of turn). */
  destroy(): void {
    this.socket.destroy()
  }
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '127.0.0.1' || /^127\./.test(host)
}

function connect(opts: SmtpOptions, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const tlsOptions: tls.ConnectionOptions = { host: opts.host, port: opts.port, servername: net.isIP(opts.host) ? undefined : opts.host, rejectUnauthorized: true, ...(opts.ca ? { ca: [...tls.rootCertificates, opts.ca] } : {}) }
    const socket = opts.security === 'tls' ? tls.connect(tlsOptions) : net.connect({ host: opts.host, port: opts.port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new SmtpError(`could not connect to ${opts.host}:${opts.port} in ${Math.round(timeoutMs / 1000)} s`))
    }, timeoutMs)
    socket.once(opts.security === 'tls' ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer)
      socket.removeAllListeners('error')
      resolve(socket)
    })
    socket.once('error', (e: Error) => {
      clearTimeout(timer)
      reject(new SmtpError(`could not connect to ${opts.host}:${opts.port}: ${e.message}`))
    })
  })
}

function upgrade(wire: Wire, opts: SmtpOptions, timeoutMs: number): Promise<void> {
  const plain = wire.socket
  plain.removeAllListeners('data')
  plain.removeAllListeners('close')
  plain.removeAllListeners('error')
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket: plain, servername: net.isIP(opts.host) ? undefined : opts.host, rejectUnauthorized: true, ...(opts.ca ? { ca: [...tls.rootCertificates, opts.ca] } : {}) })
    const timer = setTimeout(() => {
      secure.destroy()
      reject(new SmtpError('the TLS handshake took too long'))
    }, timeoutMs)
    secure.once('secureConnect', () => {
      clearTimeout(timer)
      secure.removeAllListeners('error')
      wire.attach(secure)
      resolve()
    })
    secure.once('error', (e: Error) => {
      clearTimeout(timer)
      reject(new SmtpError(`the server's certificate was not accepted: ${e.message}`))
    })
  })
}

function capabilities(reply: Reply): { auth: string[]; starttls: boolean; size?: number } {
  const caps = reply.lines.slice(1).map((l) => l.slice(4).trim().toUpperCase())
  const auth = caps.find((c) => /^AUTH[ =]/.test(c))?.slice(5).split(/\s+/).filter(Boolean) ?? []
  const size = Number(caps.find((c) => c.startsWith('SIZE '))?.slice(5))
  return { auth, starttls: caps.includes('STARTTLS'), ...(Number.isFinite(size) && size > 0 ? { size } : {}) }
}

/** The XOAUTH2 initial client response, base64. */
export function xoauth2(user: string, accessToken: string): string {
  return Buffer.from(`user=${user}\u0001auth=Bearer ${accessToken}\u0001\u0001`, 'utf8').toString('base64')
}

async function authenticate(wire: Wire, creds: SmtpCredentials, offered: string[]): Promise<void> {
  const want = creds.method ?? 'auto'
  const has = (m: string) => offered.includes(m)
  const method = want === 'xoauth2' || (want === 'auto' && creds.accessToken)
    ? 'XOAUTH2'
    : want === 'plain' ? 'PLAIN' : want === 'login' ? 'LOGIN' : has('PLAIN') ? 'PLAIN' : has('LOGIN') ? 'LOGIN' : undefined
  if (!method) throw new SmtpError(`the server offers no AUTH method FormRec can use (it offers: ${offered.join(', ') || 'none'})`)
  if (!has(method)) throw new SmtpError(`the server does not offer AUTH ${method} (it offers: ${offered.join(', ') || 'none'})`)
  if (method === 'XOAUTH2') {
    if (!creds.accessToken) throw new SmtpError('AUTH XOAUTH2 needs an access token')
    wire.write(`AUTH XOAUTH2 ${xoauth2(creds.user, creds.accessToken)}\r\n`)
    const reply = await wire.read()
    if (reply.code === 334) {
      // The server sent the error as a challenge; the client answers with an empty line and gets the real refusal.
      wire.write('\r\n')
      const failed = await wire.read()
      throw new SmtpError(`AUTH was refused: ${failed.lines.join(' ').replace(/^\d{3}[ -]/, '').slice(0, 300)}`, failed.code)
    }
    wire.expect(reply, [235], 'AUTH')
    return
  }
  if (creds.password === undefined) throw new SmtpError('AUTH needs a password')
  if (method === 'PLAIN') {
    await wire.command(`AUTH PLAIN ${Buffer.from(`\u0000${creds.user}\u0000${creds.password}`, 'utf8').toString('base64')}`, [235])
    return
  }
  await wire.command('AUTH LOGIN', [334])
  await wire.command(Buffer.from(creds.user, 'utf8').toString('base64'), [334])
  await wire.command(Buffer.from(creds.password, 'utf8').toString('base64'), [235])
}

/** Dot-stuff (a line starting with "." gets another) and end with <CRLF>.<CRLF>. `data` must use CRLF line ends. */
export function dotStuff(data: Buffer): Buffer {
  const text = data.toString('latin1')
  const stuffed = text.replace(/(^|\r\n)\./g, '$1..')
  const ended = stuffed.endsWith('\r\n') ? stuffed : `${stuffed}\r\n`
  return Buffer.from(`${ended}.\r\n`, 'latin1')
}

/** Send one message; resolves with the server's final reply text (often a queue id). */
export async function smtpSend(opts: SmtpOptions, envelope: SmtpEnvelope): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 30_000
  if (opts.security === 'none' && !isLoopback(opts.host)) throw new SmtpError('unencrypted SMTP is allowed only to this computer; use TLS or STARTTLS')
  const from = addressOf(envelope.from)
  const to = envelope.to.map(addressOf)
  const socket = await connect(opts, timeoutMs)
  const wire = new Wire(socket, timeoutMs)
  try {
    wire.expect(await wire.read(), [220], 'the greeting')
    const name = opts.hostname && /^[A-Za-z0-9.-]+$/.test(opts.hostname) ? opts.hostname : 'localhost'
    let caps = capabilities(await wire.command(`EHLO ${name}`, [250]))
    let secure = opts.security === 'tls'
    if (opts.security === 'starttls') {
      if (!caps.starttls) throw new SmtpError('the server does not offer STARTTLS, so nothing was sent (a password or message would travel in the clear)')
      await wire.command('STARTTLS', [220])
      await upgrade(wire, opts, timeoutMs)
      secure = true
      caps = capabilities(await wire.command(`EHLO ${name}`, [250]))
    }
    if (opts.auth) {
      if (!secure && !isLoopback(opts.host)) throw new SmtpError('refusing to send credentials without encryption')
      await authenticate(wire, opts.auth, caps.auth)
    }
    if (caps.size && envelope.data.length > caps.size) throw new SmtpError(`the message is ${envelope.data.length} bytes; the server accepts at most ${caps.size}`)
    await wire.command(`MAIL FROM:<${from}>`, [250])
    for (const rcpt of to) await wire.command(`RCPT TO:<${rcpt}>`, [250, 251])
    await wire.command('DATA', [354])
    wire.write(dotStuff(envelope.data))
    const done = wire.expect(await wire.read(timeoutMs * 2), [250], 'DATA')
    try {
      await wire.command('QUIT', [221], 5000)
    } catch {
      // the message is accepted; a server that hangs up without 221 changes nothing
    }
    return done.lines.join(' ').replace(/^250[ -]/, '').slice(0, 200)
  } finally {
    wire.destroy()
  }
}

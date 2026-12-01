/**
 * A PostgreSQL client with exactly what a load needs, over node:net and node:tls, no dependency: the frontend/backend
 * protocol version 3 (https://www.postgresql.org/docs/current/protocol-flow.html, message layouts in
 * protocol-message-formats.html), TLS through SSLRequest, SCRAM-SHA-256 authentication (RFC 5802 and RFC 7677, as
 * PostgreSQL's sasl-authentication.html describes it), the simple Query message, and COPY FROM STDIN
 * (CopyInResponse, CopyData, CopyDone). Nothing else: no extended protocol, no result rows, no other authentication
 * (md5 and cleartext passwords are refused with a message saying how to switch the role to scram-sha-256), no
 * channel binding (SCRAM-SHA-256, not -PLUS).
 *
 * Known gaps, on purpose: SASLprep is approximated by NFKC normalisation (identical for ordinary passwords); the
 * server's NegotiateProtocolVersion and GSS/SSPI authentication are not handled.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'

export class PgError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message)
  }
}

export interface PgOptions {
  host: string
  port: number
  user: string
  password: string
  database: string
  tls: 'verify' | 'encrypt' | 'off'
  caCert?: string
  timeoutMs?: number
}

interface Msg { type: string; body: Buffer }

const cstr = (s: string): Buffer => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])])
const int32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b }
const frame = (type: string, body: Buffer): Buffer => Buffer.concat([Buffer.from(type, 'latin1'), int32(body.length + 4), body])
const hmac = (key: Buffer, data: string | Buffer): Buffer => createHmac('sha256', key).update(data).digest()

function parseError(body: Buffer): PgError {
  const fields: Record<string, string> = {}
  let i = 0
  while (i < body.length && body[i] !== 0) {
    const code = String.fromCharCode(body[i]!)
    const end = body.indexOf(0, i + 1)
    fields[code] = body.subarray(i + 1, end < 0 ? body.length : end).toString('utf8')
    i = (end < 0 ? body.length : end) + 1
  }
  return new PgError(`${fields['S'] ?? 'ERROR'}: ${fields['M'] ?? 'the server reported an error'}${fields['D'] ? ` (${fields['D']})` : ''}`, fields['C'])
}

/** The client side of SCRAM-SHA-256 (RFC 5802): the first message, the final one with the proof, and the server's check. */
export class Scram {
  private readonly nonce = randomBytes(18).toString('base64')
  private bare = ''
  private serverFirst = ''
  private serverSignature: Buffer = Buffer.alloc(0)
  /** PostgreSQL ignores the user name in the first message (it has the startup message's), so it is empty by default. */
  constructor(private readonly password: string, nonce?: string, private readonly username = '') {
    if (nonce) this.nonce = nonce
  }

  first(): string {
    this.bare = `n=${this.username},r=${this.nonce}`
    return `n,,${this.bare}`
  }

  final(serverFirst: string): string {
    this.serverFirst = serverFirst
    const attrs = Object.fromEntries(serverFirst.split(',').map((p) => [p.slice(0, 1), p.slice(2)]))
    const r = attrs['r'] ?? ''
    const salt = Buffer.from(attrs['s'] ?? '', 'base64')
    const iterations = Number(attrs['i'])
    if (!r.startsWith(this.nonce) || r.length === this.nonce.length) throw new PgError('the server\'s SCRAM nonce does not extend ours')
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > 1_000_000 || salt.length === 0) throw new PgError('the server sent unusable SCRAM parameters')
    const salted = pbkdf2Sync(this.password.normalize('NFKC'), salt, iterations, 32, 'sha256')
    const clientKey = hmac(salted, 'Client Key')
    const storedKey = createHash('sha256').update(clientKey).digest()
    const withoutProof = `c=biws,r=${r}`
    const authMessage = `${this.bare},${serverFirst},${withoutProof}`
    const signature = hmac(storedKey, authMessage)
    const proof = Buffer.from(clientKey.map((b, i) => b ^ signature[i]!))
    this.serverSignature = hmac(hmac(salted, 'Server Key'), authMessage)
    return `${withoutProof},p=${proof.toString('base64')}`
  }

  verify(serverFinal: string): void {
    const m = /^v=(.+)$/.exec(serverFinal)
    const got = Buffer.from(m?.[1] ?? '', 'base64')
    if (!m || got.length !== this.serverSignature.length || !timingSafeEqual(got, this.serverSignature)) throw new PgError('the server could not prove it knows the password (bad SCRAM signature)')
  }
}

export class PgConnection {
  private buf = Buffer.alloc(0)
  private queue: Msg[] = []
  private waiter: (() => void) | undefined
  private failure: Error | undefined

  private constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('error', (e) => this.fail(e))
    socket.on('close', () => this.fail(new PgError('the connection closed')))
  }

  static async connect(o: PgOptions): Promise<PgConnection> {
    const timeoutMs = o.timeoutMs ?? 30_000
    const raw = net.connect({ host: o.host, port: o.port })
    raw.setTimeout(timeoutMs, () => raw.destroy(new PgError('the connection timed out')))
    await new Promise<void>((resolve, reject) => { raw.once('connect', resolve); raw.once('error', reject) })
    let socket: net.Socket = raw
    try {
      if (o.tls !== 'off') {
        raw.write(Buffer.concat([int32(8), int32(80877103)]))
        const answer = await new Promise<Buffer>((resolve, reject) => { raw.once('data', resolve); raw.once('error', reject); raw.once('close', () => reject(new PgError('the connection closed'))) })
        raw.pause()
        // One byte only: more would be a buffer-stuffing attempt (CVE-2021-23222), and an error here is not shown (CVE-2024-10977).
        if (answer.length !== 1) throw new PgError('the server answered the TLS request with more than one byte')
        if (answer[0] !== 0x53) throw new PgError('the server does not accept TLS; turn TLS on in its configuration, or set TLS to off for a server on this computer')
        socket = tls.connect({
          socket: raw, ...(net.isIP(o.host) === 0 ? { servername: o.host } : {}),
          rejectUnauthorized: o.tls === 'verify', ...(o.caCert ? { ca: o.caCert } : {}),
        })
        await new Promise<void>((resolve, reject) => { socket.once('secureConnect', resolve); socket.once('error', reject) })
        socket.setTimeout(timeoutMs, () => socket.destroy(new PgError('the connection timed out')))
      }
      const conn = new PgConnection(socket)
      await conn.startup(o)
      return conn
    } catch (error) {
      socket.destroy()
      raw.destroy()
      throw error
    }
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk])
    while (this.buf.length >= 5) {
      const length = this.buf.readInt32BE(1)
      if (length < 4) return this.fail(new PgError('the server sent a malformed message'))
      if (this.buf.length < 1 + length) break
      this.queue.push({ type: String.fromCharCode(this.buf[0]!), body: this.buf.subarray(5, 1 + length) })
      this.buf = this.buf.subarray(1 + length)
    }
    this.wake()
  }

  private fail(error: Error): void {
    this.failure ??= error
    this.wake()
  }

  private wake(): void {
    const w = this.waiter
    this.waiter = undefined
    w?.()
  }

  private async next(): Promise<Msg> {
    for (;;) {
      const m = this.queue.shift()
      if (m) return m
      if (this.failure) throw this.failure
      await new Promise<void>((resolve) => { this.waiter = resolve })
    }
  }

  private send(type: string, body: Buffer): void {
    this.socket.write(frame(type, body))
  }

  private async startup(o: PgOptions): Promise<void> {
    const params = Buffer.concat([cstr('user'), cstr(o.user), cstr('database'), cstr(o.database), cstr('application_name'), cstr('formrec'), cstr('client_encoding'), cstr('UTF8'), Buffer.from([0])])
    this.socket.write(Buffer.concat([int32(params.length + 8), int32(196608), params]))
    let scram: Scram | undefined
    for (;;) {
      const m = await this.next()
      if (m.type === 'E') throw parseError(m.body)
      if (m.type === 'Z') return
      if (m.type !== 'R') continue
      const code = m.body.readInt32BE(0)
      if (code === 0) continue
      if (code === 10) {
        const names = m.body.subarray(4).toString('utf8').split('\0').filter(Boolean)
        if (!names.includes('SCRAM-SHA-256')) throw new PgError(`the server offers ${names.join(', ') || 'no mechanism'}; FormREC uses SCRAM-SHA-256`)
        scram = new Scram(o.password)
        const first = Buffer.from(scram.first(), 'utf8')
        this.send('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(first.length), first]))
      } else if (code === 11 && scram) {
        this.send('p', Buffer.from(scram.final(m.body.subarray(4).toString('utf8')), 'utf8'))
      } else if (code === 12 && scram) {
        scram.verify(m.body.subarray(4).toString('utf8'))
      } else if (code === 3 || code === 5) {
        throw new PgError(`the server asks for ${code === 3 ? 'a clear text' : 'an md5'} password; FormREC uses SCRAM-SHA-256 (set the role's password with password_encryption = 'scram-sha-256')`)
      } else {
        throw new PgError(`the server asks for an authentication method FormREC does not speak (code ${code})`)
      }
    }
  }

  /** Run SQL with the simple protocol; the command tags it answered ("COPY 3", "BEGIN"). Throws the server's error. */
  async query(sql: string): Promise<string[]> {
    this.send('Q', cstr(sql))
    return this.finish()
  }

  /** `COPY ... FROM STDIN` with the data pieces as given; the command tag. */
  async copyIn(sql: string, data: Iterable<string | Buffer>): Promise<string> {
    this.send('Q', cstr(sql))
    let error: PgError | undefined
    for (;;) {
      const m = await this.next()
      if (m.type === 'G') break
      if (m.type === 'E') error = parseError(m.body)
      if (m.type === 'Z') throw error ?? new PgError('the server did not start a COPY')
    }
    for (const piece of data) {
      const bytes = typeof piece === 'string' ? Buffer.from(piece, 'utf8') : piece
      for (let at = 0; at < bytes.length; at += 65_536) this.send('d', bytes.subarray(at, at + 65_536))
    }
    this.socket.write(frame('c', Buffer.alloc(0)))
    const tags = await this.finish()
    return tags[0] ?? 'COPY'
  }

  private async finish(): Promise<string[]> {
    const tags: string[] = []
    let error: PgError | undefined
    for (;;) {
      const m = await this.next()
      if (m.type === 'C') tags.push(m.body.toString('utf8').replace(/\0$/, ''))
      else if (m.type === 'E') error = parseError(m.body)
      else if (m.type === 'G') this.send('f', cstr('FormREC did not expect a COPY here'))
      else if (m.type === 'Z') {
        if (error) throw error
        return tags
      }
    }
  }

  close(): void {
    try {
      this.socket.write(frame('X', Buffer.alloc(0)))
    } catch {
      // already closed
    }
    this.socket.end()
    setTimeout(() => this.socket.destroy(), 200).unref()
  }
}

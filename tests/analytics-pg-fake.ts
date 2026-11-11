/**
 * A PostgreSQL server for the analytics tests, speaking the protocol messages the load uses and checking them as the
 * documentation requires (https://www.postgresql.org/docs/current/protocol-flow.html): SSLRequest answered S and a TLS
 * handshake (or N), the StartupMessage, SCRAM-SHA-256 with the proof really verified against a known password
 * (AuthenticationSASL, SASLInitialResponse, AuthenticationSASLContinue, SASLResponse, AuthenticationSASLFinal,
 * AuthenticationOk), ParameterStatus, BackendKeyData, ReadyForQuery, simple Query messages with their transaction
 * status, COPY FROM STDIN (CopyInResponse, CopyData, CopyDone, CommandComplete), ErrorResponse, Terminate. It records
 * every statement and every COPY payload.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import { loadTls } from '../src/guests/tls.js'
import { tempDir } from './helpers.js'

export interface FakePgOptions {
  user?: string
  password?: string
  database?: string
  /** Answer the SSLRequest with N (no TLS). */
  refuseTls?: boolean
  /** A statement matching this fails with an ErrorResponse (42P01). */
  failOn?: RegExp
}

export interface FakePg {
  port: number
  cert: string
  log: string[]
  copies: { sql: string; data: string }[]
  startup: Record<string, string>[]
  sawTls: boolean
  authFailures: number
  options: FakePgOptions
  stop(): Promise<void>
}

const i32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b }
const frame = (type: string, body: Buffer): Buffer => Buffer.concat([Buffer.from(type, 'latin1'), i32(body.length + 4), body])
const cstr = (s: string): Buffer => Buffer.concat([Buffer.from(s), Buffer.from([0])])
const hmac = (k: Buffer, d: string | Buffer): Buffer => createHmac('sha256', k).update(d).digest()

function errorFrame(code: string, message: string, severity = 'ERROR'): Buffer {
  return frame('E', Buffer.concat([Buffer.from('S'), cstr(severity), Buffer.from('V'), cstr(severity), Buffer.from('C'), cstr(code), Buffer.from('M'), cstr(message), Buffer.from([0])]))
}

const ready = (status: 'I' | 'T' | 'E'): Buffer => frame('Z', Buffer.from(status))

export async function startFakePg(options: FakePgOptions = {}): Promise<FakePg> {
  const o = { user: 'formrec', password: 's3cret-pass', database: 'analytics', ...options }
  const material = await loadTls(await tempDir('formrec-fakepg-tls-'), ['127.0.0.1'])
  const fake: FakePg = { port: 0, cert: material.cert, log: [], copies: [], startup: [], sawTls: false, authFailures: 0, options: o, stop: async () => undefined }
  const sockets = new Set<net.Socket>()

  const server = net.createServer((raw) => {
    sockets.add(raw)
    raw.on('close', () => sockets.delete(raw))
    raw.on('error', () => undefined)
    let socket: net.Socket = raw
    let buf = Buffer.alloc(0)
    let phase: 'first' | 'startup' | 'sasl1' | 'sasl2' | 'ready' = 'first'
    let status: 'I' | 'T' | 'E' = 'I'
    let scram: { bare: string; serverFirst: string; nonce: string; salt: Buffer } | undefined
    let copy: { sql: string; chunks: Buffer[] } | undefined
    let lastRows = 0

    const send = (b: Buffer): void => { socket.write(b) }
    const fail = (code: string, message: string): void => { send(errorFrame(code, message, 'FATAL')); socket.end() }

    const handle = (type: string, body: Buffer): void => {
      if (phase === 'sasl1' && type === 'p') {
        const mechEnd = body.indexOf(0)
        const mech = body.subarray(0, mechEnd).toString()
        const len = body.readInt32BE(mechEnd + 1)
        const first = body.subarray(mechEnd + 5, mechEnd + 5 + len).toString()
        const m = /^n,,(n=[^,]*,r=([^,]+))$/.exec(first)
        if (mech !== 'SCRAM-SHA-256' || !m) return fail('08P01', 'bad SASLInitialResponse')
        const nonce = m[2]! + randomBytes(12).toString('base64')
        const salt = randomBytes(16)
        scram = { bare: m[1]!, serverFirst: `r=${nonce},s=${salt.toString('base64')},i=4096`, nonce, salt }
        send(frame('R', Buffer.concat([i32(11), Buffer.from(scram.serverFirst)])))
        phase = 'sasl2'
        return
      }
      if (phase === 'sasl2' && type === 'p' && scram) {
        const final = body.toString()
        const m = /^(c=biws,r=([^,]+)),p=(.+)$/.exec(final)
        const salted = pbkdf2Sync(o.password, scram.salt, 4096, 32, 'sha256')
        const clientKey = hmac(salted, 'Client Key')
        const stored = createHash('sha256').update(clientKey).digest()
        const authMessage = m ? `${scram.bare},${scram.serverFirst},${m[1]}` : ''
        const sig = hmac(stored, authMessage)
        const proof = Buffer.from(m?.[3] ?? '', 'base64')
        const recovered = Buffer.from(proof.map((b, i) => b ^ (sig[i] ?? 0)))
        if (!m || m[2] !== scram.nonce || !createHash('sha256').update(recovered).digest().equals(stored)) {
          fake.authFailures++
          return fail('28P01', `password authentication failed for user "${o.user}"`)
        }
        const serverSignature = hmac(hmac(salted, 'Server Key'), authMessage).toString('base64')
        send(frame('R', Buffer.concat([i32(12), Buffer.from(`v=${serverSignature}`)])))
        send(frame('R', i32(0)))
        send(frame('S', Buffer.concat([cstr('server_version'), cstr('16.0')])))
        send(frame('S', Buffer.concat([cstr('client_encoding'), cstr('UTF8')])))
        send(frame('K', Buffer.concat([i32(4242), i32(7)])))
        send(ready('I'))
        phase = 'ready'
        return
      }
      if (phase !== 'ready') return
      if (copy) {
        if (type === 'd') copy.chunks.push(body)
        else if (type === 'c') {
          const data = Buffer.concat(copy.chunks).toString('utf8')
          fake.copies.push({ sql: copy.sql, data })
          lastRows = data.split('\n').filter(Boolean).length
          copy = undefined
          send(frame('C', cstr(`COPY ${lastRows}`)))
          send(ready(status))
        } else if (type === 'f') {
          copy = undefined
          send(errorFrame('57014', `COPY failed: ${body.toString()}`))
          send(ready('E'))
        }
        return
      }
      if (type === 'X') { socket.end(); return }
      if (type !== 'Q') return
      const sql = body.toString('utf8').replace(/\0$/, '')
      fake.log.push(sql)
      if (o.failOn?.test(sql) && status !== 'E') {
        status = 'E'
        send(errorFrame('42P01', `relation does not exist in ${sql.slice(0, 30)}`))
        send(ready('E'))
        return
      }
      if (status === 'E' && !/^(ROLLBACK|COMMIT)/i.test(sql)) {
        send(errorFrame('25P02', 'current transaction is aborted, commands ignored until end of transaction block'))
        send(ready('E'))
        return
      }
      if (/^COPY /i.test(sql)) {
        copy = { sql, chunks: [] }
        send(frame('G', Buffer.concat([Buffer.from([0]), Buffer.from([0, 0])])))
        return
      }
      let tag = 'OK'
      if (/^BEGIN/i.test(sql)) { status = 'T'; tag = 'BEGIN' }
      else if (/^(COMMIT|ROLLBACK)/i.test(sql)) { status = 'I'; tag = /^COMMIT/i.test(sql) ? 'COMMIT' : 'ROLLBACK' }
      else if (/^CREATE SCHEMA/i.test(sql)) tag = 'CREATE SCHEMA'
      else if (/^CREATE (TEMP )?TABLE/i.test(sql)) tag = 'CREATE TABLE'
      else if (/^TRUNCATE/i.test(sql)) tag = 'TRUNCATE TABLE'
      else if (/^INSERT/i.test(sql)) tag = `INSERT 0 ${lastRows}`
      send(frame('C', cstr(tag)))
      send(ready(status))
    }

    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        if (phase === 'first' || phase === 'startup') {
          if (buf.length < 8) return
          const len = buf.readInt32BE(0)
          if (buf.length < len) return
          const code = buf.readInt32BE(4)
          const msg = buf.subarray(0, len)
          buf = buf.subarray(len)
          if (code === 80877103) {
            if (phase !== 'first') return fail('08P01', 'SSLRequest after startup')
            if (o.refuseTls) { raw.write('N'); phase = 'startup'; continue }
            raw.write('S')
            raw.removeListener('data', onData)
            const secure = new tls.TLSSocket(raw, { isServer: true, key: material.key, cert: material.cert })
            secure.on('error', () => undefined)
            fake.sawTls = true
            socket = secure
            phase = 'startup'
            buf = Buffer.alloc(0)
            secure.on('data', onData)
            return
          }
          if (code !== 196608) return fail('08P01', `unsupported protocol ${code}`)
          const params: Record<string, string> = {}
          const parts = msg.subarray(8).toString().split('\0')
          for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) params[parts[i]!] = parts[i + 1]!
          fake.startup.push(params)
          if (params['user'] !== o.user || (params['database'] ?? params['user']) !== o.database) return fail('28000', 'no such role or database')
          send(frame('R', Buffer.concat([i32(10), cstr('SCRAM-SHA-256'), Buffer.from([0])])))
          phase = 'sasl1'
          continue
        }
        if (buf.length < 5) return
        const len = buf.readInt32BE(1)
        if (buf.length < 1 + len) return
        const type = String.fromCharCode(buf[0]!)
        const body = buf.subarray(5, 1 + len)
        buf = buf.subarray(1 + len)
        handle(type, body)
      }
    }
    raw.on('data', onData)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  fake.port = (server.address() as net.AddressInfo).port
  fake.stop = async () => {
    for (const s of sockets) s.destroy()
    await new Promise<void>((r) => server.close(() => r()))
  }
  return fake
}

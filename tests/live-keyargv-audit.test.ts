/**
 * Audit of the stream key forwarder (src/features/live/keyforward.ts, rtmp-rewrite.ts): a program that opens many
 * chunk streams with half a command each cannot make the rewriter hold memory without bound; a server that accepts
 * the connection and never answers ends the attempt with a reason instead of leaving FFmpeg waiting for ever; a
 * certificate for another host name is refused and the key is never sent in the clear; and every listener and socket
 * is closed by close(), before a connection, during one, and after the server went away.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { openForward } from '../src/features/live/keyforward.js'
import { KeySwap, type Swap } from '../src/features/live/rtmp-rewrite.js'
import { tempDir } from './helpers.js'

const KEY = 'live_audit_9f8e7d6c5b4a39281706_zQxWvUtS'
const swap: Swap = { token: 'f00dfeedf00dfeedf00dfeedf00dfeed', name: KEY, app: 'live2', tcUrl: 'rtmp://example.com:1935/live2' }
const handshake = Buffer.concat([Buffer.from([3]), Buffer.alloc(1536, 1), Buffer.alloc(1536, 2)])
const opensslOk = spawnSync('openssl', ['version']).status === 0

const handles = (): number => process.getActiveResourcesInfo().filter((r) => r === 'TCPSocketWrap' || r === 'TCPServerWrap' || r === 'TLSWrap').length
const until = async (what: string, check: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}
const connectTo = (url: string): Promise<net.Socket> => {
  const socket = net.connect(Number(new URL(url).port), '127.0.0.1')
  socket.on('error', () => undefined)
  return new Promise((r) => socket.once('connect', () => r(socket)))
}
async function server(onSocket: (s: net.Socket) => void): Promise<{ port: number; close(): void }> {
  const sockets = new Set<net.Socket>()
  const s = net.createServer((c) => { sockets.add(c); c.on('error', () => undefined); onSocket(c) })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return { port: (s.address() as AddressInfo).port, close: () => { for (const c of sockets) c.destroy(); s.close() } }
}

/** A type 20 chunk (3 byte chunk stream id) that starts a command of `len` bytes and brings the first 128 of them. */
const half = (csid: number, len: number): Buffer => {
  const head = Buffer.alloc(3 + 11)
  head[0] = 1
  head[1] = (csid - 64) & 255
  head[2] = (csid - 64) >> 8
  head.writeUIntBE(len, 6, 3)
  head[9] = 20
  return Buffer.concat([head, Buffer.alloc(128, 1)])
}

describe('the rewriter holds a bounded amount', () => {
  it('refuses a connection that leaves many commands half sent on different chunk streams', () => {
    const k = new KeySwap(swap)
    k.push(handshake)
    let refused = -1
    for (let i = 0; i < 1000 && refused < 0; i += 1) {
      try { k.push(half(100 + i, 60_000)) } catch { refused = i }
    }
    expect(refused).toBeGreaterThan(0)
    expect(refused).toBeLessThan(16)
  })
})

describe('the forwarder against servers and programs that misbehave', () => {
  it('ends the attempt, with a reason and no handle left, when the server accepts and never answers', async () => {
    const before = handles()
    const silent = await server(() => undefined)
    const fwd = await openForward({ url: `rtmp://127.0.0.1:${silent.port}/live2`, key: KEY }, { answerMs: 300 })
    const client = await connectTo(fwd.url)
    client.write(handshake)
    const closed = new Promise<void>((r) => client.once('close', () => r()))
    await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('the client was never let go')), 3000))])
    expect(fwd.failure()).toMatch(/did not answer/)
    expect(fwd.failure()).not.toContain(KEY)
    fwd.close()
    silent.close()
    await until('handles to close', () => handles() <= before)
  })

  it('closes every listener and socket on close(), whether nothing connected, a program connected, or the server is gone', async () => {
    const before = handles()
    const s = await server((c) => { c.on('data', () => undefined) })
    const idle = await openForward({ url: `rtmp://127.0.0.1:${s.port}/a`, key: KEY })
    idle.close()
    const busy = await openForward({ url: `rtmp://127.0.0.1:${s.port}/a`, key: KEY })
    const client = await connectTo(busy.url)
    client.write(handshake)
    await new Promise((r) => setTimeout(r, 100))
    busy.close()
    client.destroy()
    const gone = await openForward({ url: `rtmp://127.0.0.1:${s.port}/a`, key: KEY })
    const other = await connectTo(gone.url)
    s.close()
    other.write(handshake)
    await new Promise((r) => setTimeout(r, 100))
    gone.close()
    other.destroy()
    await until('handles to close', () => handles() <= before)
  })

  it.skipIf(!opensslOk)('refuses a certificate made for another host name, and sends nothing that holds the key', async () => {
    const dir = await tempDir('formrec-fwd-audit-')
    const keyFile = path.join(dir, 'k.pem')
    const certFile = path.join(dir, 'c.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '2', '-subj', '/CN=other.example', '-addext', 'subjectAltName=DNS:other.example'], { stdio: 'ignore' })
    const cert = await readFile(certFile)
    const heard: Buffer[] = []
    const front = tls.createServer({ key: await readFile(keyFile), cert }, (c) => { c.on('data', (b) => heard.push(b)); c.on('error', () => undefined) })
    front.on('tlsClientError', () => undefined)
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r))
    const port = (front.address() as AddressInfo).port
    const fwd = await openForward({ url: `rtmps://127.0.0.1:${port}/live2`, key: KEY }, { tls: { ca: cert } })
    const client = await connectTo(fwd.url)
    client.write(Buffer.concat([handshake, Buffer.from('x'.repeat(200))]))
    await until('the failure', () => fwd.failure() !== undefined)
    expect(fwd.failure()).not.toContain(KEY)
    expect(Buffer.concat(heard).length).toBe(0)
    fwd.close()
    client.destroy()
    front.close()
  })
})

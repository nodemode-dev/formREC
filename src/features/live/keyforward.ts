/**
 * The stream key never goes to FFmpeg. A destination's FFmpeg publishes to rtmp://127.0.0.1:<port>/f/<token> where
 * the port is a listener opened for that one start of that one destination (loopback only, a random port, one
 * connection, then closed) and the token is random and single use. This module connects to the real server, itself
 * doing TLS for rtmps, and passes the RTMP stream between the two with the application, `tcUrl` and stream name in
 * the connect, releaseStream, FCPublish, publish and FCUnpublish commands replaced (rtmp-rewrite.ts); the handshake,
 * the media and everything the server says go through as they are. The key is in this process's memory and nowhere
 * else: not in an argument list, not in the environment, not on a socket that is not the real server's.
 */
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import tls, { type ConnectionOptions } from 'node:tls'
import type { Destination } from './destinations.js'
import { KeySwap, type Swap } from './rtmp-rewrite.js'

export interface Forward {
  /** What FFmpeg is told to publish to. Holds a random token and no part of the key. */
  readonly url: string
  /** Why the connection to the real server, or the stream between, failed; absent while nothing did. */
  failure(): string | undefined
  close(): void
}

export interface ForwardOptions {
  /** Extra TLS options for the connection to an rtmps server (tests give their own certificate authority). */
  tls?: ConnectionOptions
  /** How long the real server may stay silent after the connection (default 30 s) before the attempt fails. */
  answerMs?: number
}

const ANSWER_MS = 30_000

/** The real application, port, `tcUrl` and stream name of a destination, the way FFmpeg would have built them. */
export function swapFor(d: Pick<Destination, 'url' | 'key'>, token: string): { swap: Swap; host: string; port: number; secure: boolean } {
  const u = new URL(d.url)
  const secure = u.protocol === 'rtmps:'
  const port = u.port === '' ? (secure ? 443 : 1935) : Number(u.port)
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const app = u.pathname.replace(/^\/+|\/+$/g, '')
  return {
    swap: { token, name: `${d.key}${u.search}`, app, tcUrl: `${u.protocol}//${u.hostname}:${port}/${app}` },
    host,
    port,
    secure,
  }
}

/** Open the loopback listener for one start of one destination. Resolves once it is listening. */
export async function openForward(d: Pick<Destination, 'url' | 'key'>, options: ForwardOptions = {}): Promise<Forward> {
  const token = randomBytes(16).toString('hex')
  const real = swapFor(d, token)
  let failure: string | undefined
  let client: net.Socket | undefined
  let upstream: net.Socket | undefined
  let used = false
  const server = net.createServer({ pauseOnConnect: true })

  const fail = (why: string): void => {
    failure ??= why
    client?.destroy()
    upstream?.destroy()
  }

  server.on('connection', (socket) => {
    if (used) { socket.destroy(); return }
    used = true
    server.close()
    client = socket
    socket.on('error', () => upstream?.destroy())
    socket.on('close', () => upstream?.destroy())
    const up = real.secure
      ? tls.connect({ host: real.host, port: real.port, ...(net.isIP(real.host) === 0 ? { servername: real.host } : {}), ...options.tls })
      : net.connect({ host: real.host, port: real.port })
    upstream = up
    const swap = new KeySwap(real.swap)
    // FFmpeg waits for ever on a server that accepts and says nothing: end the attempt so the sender can try again.
    const silence = setTimeout(() => fail('the destination did not answer'), options.answerMs ?? ANSWER_MS)
    silence.unref()
    up.once('data', () => clearTimeout(silence))
    up.on('error', (e: Error) => fail(`could not reach the destination: ${e.message}`))
    up.on('close', () => { clearTimeout(silence); socket.destroy() })
    up.pipe(socket)
    socket.on('end', () => up.end())
    up.once(real.secure ? 'secureConnect' : 'connect', () => {
      let waiting = false
      socket.on('data', (chunk: Buffer) => {
        let pieces: Buffer[]
        try {
          pieces = swap.push(chunk)
        } catch (e) {
          fail(`the stream could not be forwarded: ${(e as Error).message}`)
          return
        }
        for (const piece of pieces) {
          if (!up.write(piece) && !waiting) {
            waiting = true
            socket.pause()
            up.once('drain', () => { waiting = false; socket.resume() })
          }
        }
      })
      socket.resume()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = (server.address() as net.AddressInfo).port
  return {
    url: `rtmp://127.0.0.1:${port}/f/${token}`,
    failure: () => failure,
    close: () => {
      server.close()
      client?.destroy()
      upstream?.destroy()
    },
  }
}

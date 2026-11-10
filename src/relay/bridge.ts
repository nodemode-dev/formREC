/**
 * The owner's bridge, the relay's half: how an agent signed in as the owner reaches the full FormRec tool set on the
 * owner's computer without the computer accepting any inbound connection. The computer keeps an outbound long poll
 * open to the relay, signed with its Ed25519 relay key (sign.ts), and answers what the relay forwards:
 *   POST /relay-api/bridge/poll    (owner key) held up to 25 seconds; answers { calls: [{ id, session, kind, message }] }
 *   POST /relay-api/bridge/reply   (owner key) { id, response? | status+error? } for one call
 *   GET|PUT /relay-api/bridge      (owner key) { enabled, ownerEmail }: the switch, and the address the owner signs in with
 * `BridgeHub.call` queues one JSON-RPC message for the computer and waits for its reply; with no computer polling it
 * fails at once with BridgeOffline, which /mcp/bridge turns into a clear "offline" error. The switch and the owner's
 * address live in <data>/relay/bridge.json (0600), read on each use. Nothing is stored about the calls themselves.
 */
import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { readText } from '../store/sealed.js'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite } from '../store/library.js'

export const POLL_HOLD_MS = 25_000
/** After a poll ends the computer has this long to ask again before it counts as gone. */
export const GRACE_MS = 5_000
export const CALL_TIMEOUT_MS = 5 * 60_000

export const BridgeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** The address the owner signs in with on the relay; only this identity may use /mcp/bridge. */
  ownerEmail: z.string().trim().toLowerCase().max(254).refine((v) => v === '' || /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v), 'not an email address').default(''),
})
export type BridgeConfig = z.infer<typeof BridgeConfigSchema>

const file = (dataDir: string): string => path.join(dataDir, 'relay', 'bridge.json')

export async function readBridgeConfig(dataDir: string): Promise<BridgeConfig> {
  try {
    return BridgeConfigSchema.parse(JSON.parse(await readText(file(dataDir))))
  } catch {
    return BridgeConfigSchema.parse({})
  }
}

export async function writeBridgeConfig(dataDir: string, value: BridgeConfig): Promise<BridgeConfig> {
  const saved = BridgeConfigSchema.parse(value)
  await mkdir(path.dirname(file(dataDir)), { recursive: true, mode: 0o700 })
  await atomicWrite(file(dataDir), `${JSON.stringify(saved, null, 2)}\n`)
  return saved
}

/** One thing for the computer to do: run a JSON-RPC message in a session, or end the session. */
export interface BridgeCall {
  id: string
  session: string
  kind: 'rpc' | 'close'
  message?: unknown
}

/** What the computer answers: the JSON-RPC response (none for a notification), or an HTTP-style failure. */
export interface BridgeReply {
  response?: unknown
  status?: number
  error?: string
}

export class BridgeOffline extends Error {
  constructor() {
    super('FormRec on the owner\'s computer is offline: it is not running or not connected to this relay')
  }
}

export class BridgeTimeout extends Error {
  constructor() {
    super('the owner\'s computer did not answer in time')
  }
}

interface Waiter {
  wake(calls: BridgeCall[]): void
}

export class BridgeHub {
  private queue: BridgeCall[] = []
  private waiter: Waiter | undefined
  private pending = new Map<string, { resolve(reply: BridgeReply): void; reject(error: Error): void; timer: NodeJS.Timeout }>()
  private lastSeen = 0

  constructor(private readonly now: () => number = Date.now) {}

  online(): boolean {
    return this.waiter !== undefined || this.now() - this.lastSeen < GRACE_MS
  }

  /** The computer asks for work: calls already queued answer at once; otherwise the answer waits for one (or ends empty). */
  poll(holdMs = POLL_HOLD_MS, closed?: (cb: () => void) => void): Promise<BridgeCall[]> {
    this.waiter?.wake([])
    this.lastSeen = this.now()
    if (this.queue.length > 0) {
      const calls = this.queue
      this.queue = []
      return Promise.resolve(calls)
    }
    return new Promise<BridgeCall[]>((resolve) => {
      let done = false
      const finish = (calls: BridgeCall[]): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (this.waiter === waiter) this.waiter = undefined
        this.lastSeen = this.now()
        resolve(calls)
      }
      const waiter: Waiter = { wake: finish }
      const timer = setTimeout(() => finish([]), holdMs)
      timer.unref()
      this.waiter = waiter
      closed?.(() => finish([]))
    })
  }

  /** Queue a message for the computer and wait for what it answers. */
  call(session: string, kind: BridgeCall['kind'], message: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<BridgeReply> {
    if (!this.online()) return Promise.reject(new BridgeOffline())
    const id = randomBytes(12).toString('base64url')
    return new Promise<BridgeReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BridgeTimeout())
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      const call: BridgeCall = { id, session, kind, message }
      if (this.waiter) this.waiter.wake([call])
      else {
        this.queue.push(call)
        const giveUp = setTimeout(() => {
          const at = this.queue.findIndex((q) => q.id === id)
          if (at < 0) return
          this.queue.splice(at, 1)
          clearTimeout(timer)
          this.pending.delete(id)
          reject(new BridgeOffline())
        }, GRACE_MS)
        giveUp.unref()
      }
    })
  }

  /** The computer's answer to one call; false for a call that is not waiting (late or unknown). */
  reply(id: string, reply: BridgeReply): boolean {
    const p = this.pending.get(id)
    if (!p) return false
    this.pending.delete(id)
    clearTimeout(p.timer)
    p.resolve(reply)
    return true
  }

  /** Fail what is waiting (the relay is closing or the switch went off). */
  dropAll(error: Error = new BridgeOffline()): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(error)
      this.pending.delete(id)
    }
    this.queue = []
    this.waiter?.wake([])
  }
}

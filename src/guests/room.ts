/**
 * The room: which session guests are recording into, who is here, and the
 * WebRTC signalling between the host and each guest (offers, answers and ICE
 * candidates, relayed and never inspected). Everything here is in memory.
 */
export const ONLINE_MS = 6_000
export const MAX_QUEUE = 200
export const MAX_PENDING_PER_SENDER = 60
export const MAX_SIGNAL_BYTES = 64 * 1024
/** A studio page asks for its signals all the time; one silent this long was closed or crashed. */
export const HOST_GONE_MS = 2 * 60 * 1000

export type GuestStatus = 'waiting' | 'recording' | 'sending' | 'sent' | 'no-devices'
export interface Presence {
  id: string
  name: string
  status: GuestStatus
  seen: number
}
export interface Signal {
  n: number
  from: string
  to: string
  data: unknown
}

export class SignalError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const STATUSES: ReadonlySet<string> = new Set(['waiting', 'recording', 'sending', 'sent', 'no-devices'])

export class Room {
  private sessionId: string | undefined
  private hostAt = 0
  private people = new Map<string, Presence>()
  private queues = new Map<string, Signal[]>()
  private counter = 0
  private hostSeen: number | undefined

  constructor(private readonly clock: () => number = Date.now) {}

  open(sessionId: string | undefined): void {
    this.sessionId = sessionId
    this.hostSeen = undefined
    this.hostAt = this.clock()
  }

  /** The page whose take has the room asked about it, or sent part of it. */
  hostHere(): void {
    this.hostAt = this.clock()
  }

  hostSilentMs(): number {
    return this.clock() - this.hostAt
  }

  get session(): string | undefined {
    return this.sessionId
  }

  /** The studio page that had this session is gone. Never true of a session no page asked for (the browser extension's). */
  get hostGone(): boolean {
    return this.hostSeen !== undefined && this.clock() - this.hostSeen >= HOST_GONE_MS
  }

  checkIn(id: string, name: string, status?: string): void {
    const before = this.people.get(id)
    const next: Presence = {
      id,
      name,
      status: status && STATUSES.has(status) ? (status as GuestStatus) : (before?.status ?? 'waiting'),
      seen: this.clock(),
    }
    this.people = new Map([...this.people, [id, next]])
  }

  guests(): (Presence & { online: boolean })[] {
    const now = this.clock()
    return [...this.people.values()].map((p) => ({ ...p, online: now - p.seen < ONLINE_MS }))
  }

  /** Remove a guest, and tell the host to hang up its call (a removed device must not stay on the line). */
  forget(id: string): void {
    this.people = new Map([...this.people].filter(([k]) => k !== id))
    this.queues = new Map([...this.queues].filter(([k]) => k !== id).map(([k, q]) => [k, q.filter((s) => s.from !== id)]))
    this.counter += 1
    const bye: Signal = { n: this.counter, from: id, to: 'host', data: { type: 'bye' } }
    this.queues = new Map([...this.queues, ['host', [...(this.queues.get('host') ?? []), bye].slice(-MAX_QUEUE)]])
  }

  /** Everyone leaves (guests turned off). */
  forgetAll(): void {
    for (const id of [...this.people.keys()]) this.forget(id)
  }

  /**
   * Relay a message; guests may only talk to the host, the host to anyone.
   * Each recipient has its own queue, and a sender may have only so many
   * messages waiting, so one guest cannot crowd out the others' calls.
   */
  send(from: string, to: string, data: unknown): Signal {
    if (from !== 'host' && to !== 'host') throw new SignalError(403, 'guests signal the host only')
    if (JSON.stringify(data ?? null).length > MAX_SIGNAL_BYTES) throw new SignalError(413, 'signal too large')
    const queue = this.queues.get(to) ?? []
    if (from !== 'host' && queue.filter((s) => s.from === from).length >= MAX_PENDING_PER_SENDER) {
      throw new SignalError(429, 'too many signals waiting')
    }
    this.counter += 1
    const signal: Signal = { n: this.counter, from, to, data }
    this.queues = new Map([...this.queues, [to, [...queue, signal].slice(-MAX_QUEUE)]])
    return signal
  }

  /** Messages for `to` after n; reading them lets the older ones go. */
  receive(to: string, after: number): Signal[] {
    if (to === 'host') this.hostSeen = this.clock()
    const queue = (this.queues.get(to) ?? []).filter((s) => s.n > after)
    this.queues = new Map([...this.queues, [to, queue]])
    return queue
  }
}

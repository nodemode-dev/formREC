/**
 * The live call. Each guest calls the host (the guest makes the offer); the
 * host answers with its camera and a mix-minus: everyone in the room except
 * that guest. On the local network no STUN or TURN server is needed, so none
 * is used. The call is only for talking: every track is recorded where it is
 * captured, so a broken call never breaks a recording.
 */
export interface Inbox {
  fetch(after: number): Promise<{ n: number; from: string; data: unknown }[]>
  send(to: string, data: unknown): Promise<void>
}

/** Every message names the call it belongs to, so a stale answer or candidate is ignored. */
type Signal =
  | { type: 'offer' | 'answer'; sdp: string; call: string }
  | { type: 'candidate'; candidate: RTCIceCandidateInit; call: string }
  | { type: 'bye' }

const CONFIG: RTCConfiguration = { iceServers: [] }
export const POLL_MS = 700

/** Poll the inbox and hand each message on, until stopped. */
export function pollSignals(inbox: Inbox, handle: (from: string, data: Signal) => Promise<void>): () => void {
  let after = 0
  let live = true
  const loop = async (): Promise<void> => {
    while (live) {
      try {
        const batch = await inbox.fetch(after)
        for (const s of newestCalls(batch)) {
          after = Math.max(after, s.n)
          await handle(s.from, s.data as Signal).catch(() => undefined)
        }
        after = batch.reduce((n, s) => Math.max(n, s.n), after)
      } catch {
        // the server is briefly away; keep polling
      }
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
  }
  void loop()
  return () => { live = false }
}

/** Drop each sender's messages from before its newest offer (an old call). */
export function newestCalls<T extends { from: string; data: unknown }>(batch: T[]): T[] {
  const lastOffer = new Map<string, number>()
  batch.forEach((s, i) => {
    if ((s.data as { type?: string })?.type === 'offer') lastOffer.set(s.from, i)
  })
  return batch.filter((s, i) => i >= (lastOffer.get(s.from) ?? 0))
}

/** Candidates that arrive before the description they belong to wait for it. */
class Candidates {
  private waiting: RTCIceCandidateInit[] = []

  async add(pc: RTCPeerConnection, candidate: RTCIceCandidateInit): Promise<void> {
    if (pc.remoteDescription) await pc.addIceCandidate(candidate).catch(() => undefined)
    else this.waiting = [...this.waiting, candidate]
  }

  async flush(pc: RTCPeerConnection): Promise<void> {
    const all = this.waiting
    this.waiting = []
    for (const c of all) await pc.addIceCandidate(c).catch(() => undefined)
  }
}

/**
 * Chrome plays a remote WebRTC stream into Web Audio only while a media
 * element also holds it, so each remote stream gets a muted one.
 */
function keepAlive(stream: MediaStream): HTMLAudioElement {
  const el = new Audio()
  el.muted = true
  el.srcObject = stream
  void el.play().catch(() => undefined)
  return el
}

interface Peer {
  pc: RTCPeerConnection
  call: string
  candidates: Candidates
  mix: MediaStreamAudioDestinationNode
  source?: MediaStreamAudioSourceNode
  holder?: HTMLAudioElement
  stream?: MediaStream
}

export class HostCall {
  private peers = new Map<string, Peer>()
  private readonly ctx = new AudioContext()
  private readonly hostVoice: MediaStreamAudioSourceNode | undefined
  private readonly stop: () => void

  constructor(
    private readonly inbox: Inbox,
    private readonly local: { mic?: MediaStream; camera?: MediaStream },
    private readonly onGuests: (guests: { id: string; stream: MediaStream }[]) => void,
  ) {
    this.hostVoice = local.mic ? this.ctx.createMediaStreamSource(local.mic) : undefined
    this.stop = pollSignals(inbox, (from, data) => this.handle(from, data))
  }

  async resume(): Promise<void> {
    await this.ctx.resume()
  }

  close(): void {
    this.stop()
    for (const id of [...this.peers.keys()]) this.drop(id)
    void this.ctx.close()
  }

  private async handle(from: string, data: Signal): Promise<void> {
    if (data.type === 'offer') return this.answer(from, data.sdp, data.call)
    const peer = this.peers.get(from)
    if (data.type === 'candidate' && peer && peer.call === data.call) await peer.candidates.add(peer.pc, data.candidate)
    if (data.type === 'bye') this.drop(from)
  }

  private async answer(from: string, sdp: string, call: string): Promise<void> {
    this.drop(from)
    const pc = new RTCPeerConnection(CONFIG)
    const mix = this.ctx.createMediaStreamDestination()
    const peer: Peer = { pc, call, candidates: new Candidates(), mix }
    this.peers = new Map([...this.peers, [from, peer]])
    // What this guest hears: the host and every other guest, never themselves.
    this.hostVoice?.connect(mix)
    for (const [id, other] of this.peers) if (id !== from) other.source?.connect(mix)
    mix.stream.getAudioTracks().forEach((t) => pc.addTrack(t, mix.stream))
    this.local.camera?.getVideoTracks().forEach((t) => pc.addTrack(t, this.local.camera!))
    pc.addEventListener('icecandidate', (e) => {
      if (e.candidate) void this.inbox.send(from, { type: 'candidate', candidate: e.candidate.toJSON(), call })
    })
    pc.addEventListener('track', (e) => this.received(from, e.streams[0] ?? new MediaStream([e.track])))
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.drop(from)
    })
    await pc.setRemoteDescription({ type: 'offer', sdp })
    await peer.candidates.flush(pc)
    await pc.setLocalDescription(await pc.createAnswer())
    await this.inbox.send(from, { type: 'answer', sdp: pc.localDescription!.sdp, call })
  }

  private received(from: string, stream: MediaStream): void {
    const peer = this.peers.get(from)
    if (!peer) return
    if (stream.getAudioTracks().length > 0 && !peer.source) {
      peer.holder = keepAlive(stream)
      peer.source = this.ctx.createMediaStreamSource(stream)
      peer.source.connect(this.ctx.destination)
      for (const [id, other] of this.peers) if (id !== from) peer.source.connect(other.mix)
    }
    peer.stream = stream
    this.report()
  }

  private drop(id: string): void {
    const peer = this.peers.get(id)
    if (!peer) return
    peer.source?.disconnect()
    // Nothing else may keep feeding this guest's mix once they have gone.
    for (const [other, p] of this.peers) if (other !== id) safeDisconnect(p.source, peer.mix)
    safeDisconnect(this.hostVoice, peer.mix)
    peer.mix.stream.getTracks().forEach((t) => t.stop())
    peer.holder?.pause()
    peer.pc.close()
    this.peers = new Map([...this.peers].filter(([k]) => k !== id))
    this.report()
  }

  private report(): void {
    this.onGuests([...this.peers].flatMap(([id, p]) => (p.stream ? [{ id, stream: p.stream }] : [])))
  }
}

function safeDisconnect(from: AudioNode | undefined, to: AudioNode): void {
  try {
    from?.disconnect(to)
  } catch {
    // was not connected
  }
}

export class GuestCall {
  private pc: RTCPeerConnection | undefined
  private call = ''
  private candidates = new Candidates()
  private readonly stop: () => void
  private retry: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly inbox: Inbox,
    private readonly local: MediaStream[],
    private readonly onHost: (track: MediaStreamTrack | undefined, state: string) => void,
  ) {
    this.stop = pollSignals(inbox, (_from, data) => this.handle(data))
    void this.dial()
  }

  close(): void {
    this.stop()
    clearTimeout(this.retry)
    void this.inbox.send('host', { type: 'bye' }).catch(() => undefined)
    this.pc?.close()
  }

  private async dial(): Promise<void> {
    this.pc?.close()
    const pc = new RTCPeerConnection(CONFIG)
    const call = Math.random().toString(36).slice(2, 10)
    this.pc = pc
    this.call = call
    this.candidates = new Candidates()
    for (const stream of this.local) stream.getTracks().forEach((t) => pc.addTrack(t, stream))
    if (this.local.every((s) => s.getVideoTracks().length === 0)) pc.addTransceiver('video', { direction: 'recvonly' })
    pc.addEventListener('icecandidate', (e) => {
      if (e.candidate) void this.inbox.send('host', { type: 'candidate', candidate: e.candidate.toJSON(), call })
    })
    pc.addEventListener('track', (e) => this.onHost(e.track, pc.connectionState))
    pc.addEventListener('connectionstatechange', () => {
      this.onHost(undefined, pc.connectionState)
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') this.later()
    })
    await pc.setLocalDescription(await pc.createOffer())
    await this.inbox.send('host', { type: 'offer', sdp: pc.localDescription!.sdp, call })
    this.later(10_000)
  }

  /** Call again if not connected by then. */
  private later(ms = 3000): void {
    clearTimeout(this.retry)
    this.retry = setTimeout(() => {
      if (this.pc?.connectionState !== 'connected') void this.dial()
    }, ms)
  }

  private async handle(data: Signal): Promise<void> {
    const pc = this.pc
    if (!pc || data.type === 'bye' || data.call !== this.call) return
    if (data.type === 'answer' && pc.signalingState === 'have-local-offer') {
      await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp })
      await this.candidates.flush(pc)
    }
    if (data.type === 'candidate') await this.candidates.add(pc, data.candidate)
  }
}

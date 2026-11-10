/**
 * A local fake meeting: a page that asks for a name, has a Join button (and holds the guest in a lobby until it is
 * admitted, when asked), plays a test video with sound, has a chat box, shows how many people are in, and ends the
 * meeting a few seconds after someone joined. The server records what the guest did (name, chat lines, leaving).
 */
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { tempDir } from './helpers.js'

export interface FakeMeeting {
  url: string
  joined: string[]
  chat: string[]
  left: number
  /** Let the guest in from the lobby. */
  admit(): void
  close(): Promise<void>
}

export interface FakeMeetingOptions {
  /** The meeting ends this long after the first guest joins. */
  endAfterMs: number
  /** Hold the guest in a lobby until admit(). */
  lobby?: boolean
  /** After this long the page reports one person in (the guest is alone). */
  aloneAfterMs?: number
  /** Have no chat box. */
  noChat?: boolean
}

/** A 3 second clip: a moving test picture and a 440 Hz tone. */
export async function makeClip(): Promise<string> {
  const file = path.join(await tempDir('formrec-clip-'), 'clip.webm')
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libvpx', '-b:v', '300k', '-c:a', 'libopus', file])
  return file
}

const PAGE = (noChat: boolean) => `<!doctype html><meta charset="utf-8"><title>Fake meeting</title>
<body style="font:16px system-ui;margin:0;background:#111;color:#eee">
<div id="prejoin" style="padding:2rem"><h1>Ready to join?</h1>
<input type="text" placeholder="Your name" id="name"><button id="join">Ask to join</button></div>
<div id="lobby" hidden style="padding:2rem">Asking to be let in...</div>
<div id="room" hidden style="padding:1rem"><video id="v" src="/clip.webm" autoplay loop playsinline width="480"></video>
<div data-testid="participant-count" id="count">2</div>
${noChat ? '' : '<div id="log"></div><textarea id="msg" placeholder="Send a message" aria-label="Send a message"></textarea>'}
<button id="leave" aria-label="Leave call">Leave call</button></div>
<div id="over" hidden style="padding:2rem">The meeting has ended</div>
<script>
const $ = (id) => document.getElementById(id)
const show = (id) => { for (const x of ['prejoin','lobby','room','over']) $(x).hidden = x !== id }
$('join').onclick = async () => { const r = await (await fetch('/join', { method: 'POST', body: $('name').value })).json(); poll() }
$('leave').onclick = async () => { await fetch('/leave', { method: 'POST' }); show('over') }
const msg = $('msg'); if (msg) msg.addEventListener('keydown', async (e) => { if (e.key === 'Enter') { e.preventDefault(); await fetch('/chat', { method: 'POST', body: msg.value }); $('log').textContent += msg.value + '\\n'; msg.value = '' } })
let last = ''
async function poll() { const s = await (await fetch('/state')).json(); if (s.state !== last) { last = s.state; show(s.state === 'in' ? 'room' : s.state === 'lobby' ? 'lobby' : s.state === 'ended' ? 'over' : 'prejoin') } $('count').textContent = String(s.count); if (s.state !== 'ended') setTimeout(poll, 400) }
</script>`

export async function fakeMeeting(o: FakeMeetingOptions): Promise<FakeMeeting> {
  const clip = await readFile(await makeClip())
  const joined: string[] = []
  const chat: string[] = []
  let admitted = !o.lobby
  let joinedAt = 0
  let left = 0
  const state = () => {
    if (!joinedAt) return { state: 'prejoin', count: 1 }
    if (!admitted) return { state: 'lobby', count: 1 }
    if (left || Date.now() - joinedAt > o.endAfterMs) return { state: 'ended', count: 0 }
    return { state: 'in', count: o.aloneAfterMs !== undefined && Date.now() - joinedAt > o.aloneAfterMs ? 1 : 2 }
  }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const url = req.url ?? '/'
      if (req.method === 'POST' && url === '/join') { joined.push(body); joinedAt ||= Date.now(); res.end('{}'); return }
      if (req.method === 'POST' && url === '/chat') { chat.push(body); res.end('{}'); return }
      if (req.method === 'POST' && url === '/leave') { left += 1; res.end('{}'); return }
      if (url === '/state') { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state())); return }
      if (url === '/clip.webm') { res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': clip.length }).end(clip); return }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE(o.noChat === true))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/meeting`,
    joined, chat,
    get left() { return left },
    admit() { admitted = true; joinedAt = Date.now() },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }),
  }
}

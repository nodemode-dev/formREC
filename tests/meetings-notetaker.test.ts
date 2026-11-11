/**
 * FormRec Notetaker against a local fake meeting page (tests/meetings-fake.ts): it joins as "FormRec Notetaker
 * (recording)", is held in a lobby until admitted, posts the consent message in the chat, records the page's picture and
 * sound, leaves when the meeting ends (or when alone, or when stopped), and the recording appears in the library with
 * chapters, a transcript stub, the meeting file and the recap document. Crosses meetings, runner (capture), library,
 * transcripts, ai and the workspace policy. Real Chromium, real FFmpeg, real HTTP; only the meeting product is faked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { fakeMeeting, type FakeMeeting } from './meetings-fake.js'
import { startSmtp, type SmtpServer } from './mail-helpers.js'
import { tempDir } from './helpers.js'

const TOKEN = 'n'.repeat(40)
let app: App
let base: string
let dataDir: string
let smtp: SmtpServer

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api/${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

async function finished(id: string, timeoutMs = 90_000): Promise<any> {
  const until = Date.now() + timeoutMs
  for (;;) {
    const runs = (await api('GET', 'meetings/notetaker')).body.runs as any[]
    const run = runs.find((r) => r.id === id)
    if (run && ['saved', 'failed', 'stopped'].includes(run.state)) {
      // The recap is made right after the save.
      await new Promise((r) => setTimeout(r, 3000))
      return ((await api('GET', 'meetings/notetaker')).body.runs as any[]).find((r) => r.id === id)
    }
    if (Date.now() > until) throw new Error(`run ${id} did not finish: ${JSON.stringify(run)}`)
    await new Promise((r) => setTimeout(r, 300))
  }
}

function probe(file: string): { streams: string[]; durationS: number; meanDb: number } {
  const info = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-show_entries', 'format=duration', '-of', 'json', file], { encoding: 'utf8' })
  const j = JSON.parse(info) as { streams: { codec_type: string }[]; format: { duration: string } }
  const vol = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' }).stderr
  return { streams: j.streams.map((s) => s.codec_type), durationS: Number(j.format.duration), meanDb: Number(/mean_volume: (-?[\d.]+) dB/.exec(vol)?.[1] ?? -91) }
}

beforeAll(async () => {
  dataDir = await tempDir('formrec-mt-')
  app = createApp({ dataDir, token: TOKEN, webDir: path.resolve(import.meta.dirname, '..', 'web'), guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  await api('PUT', 'meetings/settings', { notetaker: { admitMinutes: 1 } })
  // The recap email goes through the real src/mail to a local SMTP server.
  smtp = await startSmtp({ mode: 'plain' })
  await api('PUT', 'mail/settings', { provider: 'smtp', from: 'Notetaker <notes@example.com>', smtp: { host: '127.0.0.1', port: smtp.port, security: 'none' } })
}, 60_000)
afterAll(async () => {
  await app?.close()
  await smtp?.close()
})

describe('FormRec Notetaker on a fake meeting', () => {
  let meeting: FakeMeeting
  afterAll(async () => { await meeting?.close() })

  it('joins by name, waits in the lobby, posts the consent message, records picture and sound, leaves when the meeting ends', async () => {
    meeting = await fakeMeeting({ endAfterMs: 6000, lobby: true })
    const started = await api('POST', 'meetings/notetaker', { url: meeting.url, title: 'Weekly sync', meeting: { attendees: ['ada@example.com', 'bob@example.com'], organizer: 'Ada' } })
    expect(started.status).toBe(202)
    // It is held in the lobby: nobody was admitted yet, and it asked with its name.
    await vi_waitFor(() => meeting.joined.length === 1)
    expect(meeting.joined[0]).toBe('FormRec Notetaker (recording)')
    await expect.poll(async () => (await api('GET', 'meetings/notetaker')).body.runs[0].state, { timeout: 30_000, interval: 100 }).toBe('waiting')
    meeting.admit()
    const run = await finished(started.body.id)
    expect(run.state).toBe('saved')
    expect(run.ended).toBe('meeting-ended')
    expect(run.chatPosted).toBe(true)
    expect(meeting.chat[0]).toMatch(/being recorded by FormRec/)
    expect(meeting.left).toBeGreaterThanOrEqual(0)

    // The recording is in the library with chapters, picture, sound and a transcript.
    const rec = (await api('GET', `recordings/${run.recording}`)).body
    expect(rec.title).toBe('Weekly sync')
    expect(rec.durationMs).toBeGreaterThan(3000)
    expect(rec.chapters.map((c: any) => c.stepId)).toEqual(expect.arrayContaining(['joined', 'consent', 'left']))
    const dir = path.join(dataDir, 'recordings', run.recording)
    const media = probe(path.join(dir, 'video.webm'))
    expect(media.streams).toEqual(expect.arrayContaining(['video', 'audio']))
    expect(media.meanDb).toBeGreaterThan(-45)
    const transcript = JSON.parse(await readFile(path.join(dir, 'transcripts.json'), 'utf8'))
    expect(transcript.segments.length).toBeGreaterThan(0)
    expect(transcript.segments.map((s: any) => s.text).join(' ')).toMatch(/joined the meeting/)

    // The meeting file, the recap document and the recap email.
    const file = (await api('GET', `meetings/recordings/${run.recording}`)).body
    expect(file).toMatchObject({ via: 'notetaker', notetakerName: 'FormRec Notetaker (recording)', attendees: ['ada@example.com', 'bob@example.com'], consent: { posted: true } })
    const recap = await readFile(path.join(dir, 'meeting-recap.md'), 'utf8')
    expect(recap).toMatch(/Weekly sync: meeting recap/)
    expect(recap).toMatch(/Attendees: ada@example.com, bob@example.com/)
    const emailed = await api('POST', `meetings/recordings/${run.recording}/email`, {})
    expect(emailed.body).toMatchObject({ sent: true, via: 'smtp' })
    expect(smtp.messages[0]).toMatchObject({ from: 'notes@example.com', to: ['ada@example.com', 'bob@example.com'] })
    expect(smtp.messages[0]!.raw).toContain('Subject: Recap: Weekly sync')
  }, 120_000)

  it('leaves when it is alone, and says plainly when the host never admits it', async () => {
    const alone = await fakeMeeting({ endAfterMs: 60_000, aloneAfterMs: 1500, noChat: true })
    await api('PUT', 'meetings/settings', { notetaker: { aloneSeconds: 5 } })
    const started = await api('POST', 'meetings/notetaker', { url: alone.url, title: 'Alone call' })
    const run = await finished(started.body.id)
    expect(run.state).toBe('saved')
    expect(run.ended).toBe('alone')
    expect(run.chatPosted).toBe(false)
    await alone.close()

    const lobby = await fakeMeeting({ endAfterMs: 60_000, lobby: true })
    const timid = await api('POST', 'meetings/notetaker', { url: lobby.url, title: 'Never admitted' })
    await new Promise((r) => setTimeout(r, 2500))
    // Stopping while it waits leaves nothing behind.
    await api('POST', `meetings/notetaker/${timid.body.id}/stop`)
    const failed = await finished(timid.body.id)
    expect(['failed', 'stopped']).toContain(failed.state)
    const list = (await api('GET', 'recordings')).body
    expect(JSON.stringify(list)).not.toMatch(/Never admitted/)
    await lobby.close()
  }, 180_000)

  it('is refused when the workspace policy turned the notetaker off, and for a link that is not https', async () => {
    await api('PATCH', 'workspace/policy', { notetaker: false })
    const off = await api('POST', 'meetings/notetaker', { url: 'https://meet.google.com/abc-defg-hij' })
    expect(off.status).toBe(403)
    expect(off.body.error).toMatch(/turned FormRec Notetaker off/)
    await api('PATCH', 'workspace/policy', { notetaker: true })
    const bad = await api('POST', 'meetings/notetaker', { url: 'http://example.com/meeting' })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toMatch(/https/)
  })
})

async function vi_waitFor(check: () => boolean, ms = 60_000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 200))
  }
}

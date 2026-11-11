/**
 * Fragmented MP4 as a WebKit MediaRecorder writes it, made with FFmpeg, and a take posted through the session routes
 * the way the studio's recorder does it (a track announced, 2 s pieces in order, the track ended, the take saved).
 */
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** ftyp, an empty moov, then a moof and mdat per fragment: what `MediaRecorder` hands out in pieces. */
export async function fragmentedMp4(dir: string, name: string, kind: 'screen' | 'camera' | 'mic', seconds: number): Promise<Buffer> {
  const file = path.join(dir, `${name}.mp4`)
  const videoIn = ['-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=30:duration=${seconds}`]
  const audioIn = ['-f', 'lavfi', '-i', `sine=frequency=${kind === 'mic' ? 440 : 660}:duration=${seconds}`]
  const videoOut = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30']
  const audioOut = ['-c:a', 'aac', '-b:a', '96k']
  const inputs = kind === 'mic' ? [...audioIn, ...audioOut] : kind === 'screen' ? [...videoIn, ...videoOut] : [...videoIn, ...audioIn, ...videoOut, ...audioOut]
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...inputs, '-frag_duration', '1000000', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', file])
  return readFile(file)
}

/** The top-level boxes of an MP4: type and bytes. */
export function boxes(data: Buffer): { type: string; bytes: Buffer }[] {
  const out: { type: string; bytes: Buffer }[] = []
  for (let at = 0; at + 8 <= data.length;) {
    const size = data.readUInt32BE(at)
    if (size < 8) break
    out.push({ type: data.subarray(at + 4, at + 8).toString('latin1'), bytes: data.subarray(at, at + size) })
    at += size
  }
  return out
}

/** Pieces of about two seconds: the first carries the ftyp and moov, each next two fragments (one second each). */
export function pieces(data: Buffer): Buffer[] {
  const all = boxes(data)
  const init = all.filter((b) => b.type === 'ftyp' || b.type === 'moov').map((b) => b.bytes)
  const fragments: Buffer[] = []
  for (const b of all) {
    if (b.type === 'moof') fragments.push(b.bytes)
    else if (b.type === 'mdat') fragments[fragments.length - 1] = Buffer.concat([fragments[fragments.length - 1]!, b.bytes])
  }
  const out: Buffer[] = []
  for (let i = 0; i < fragments.length; i += 2) {
    out.push(Buffer.concat([...(i === 0 ? init : []), ...fragments.slice(i, i + 2)]))
  }
  return out
}

export type Call = (path: string, method?: string, body?: unknown) => Promise<{ status: number; json: any }>

/** A take with a screen and a microphone track, both MP4, recorded, stopped and saved as a recorder would. Returns the recording id. */
export async function postMp4Take(call: Call, base: string, token: string, dir: string, title: string, seconds = 6): Promise<string> {
  const session = (await call('/api/sessions', 'POST', { title, mode: 'screen' })).json
  await call(`/api/sessions/${session.id}/control`, 'POST', { action: 'start' })
  const sources = [
    { kind: 'screen', mime: 'video/mp4;codecs=avc1.640028,mp4a.40.2', data: await fragmentedMp4(dir, `${session.id}-screen`, 'screen', seconds) },
    { kind: 'mic', mime: 'audio/mp4;codecs=mp4a.40.2', data: await fragmentedMp4(dir, `${session.id}-mic`, 'mic', seconds) },
  ] as const
  const tracks: { id: string; parts: Buffer[] }[] = []
  for (const s of sources) {
    const made = await call(`/api/sessions/${session.id}/tracks`, 'POST', { kind: s.kind, mime: s.mime, startedAt: Date.now() })
    if (made.status !== 201) throw new Error(`track refused: ${made.status} ${JSON.stringify(made.json)}`)
    tracks.push({ id: made.json.id, parts: pieces(s.data) })
  }
  const rounds = Math.max(...tracks.map((t) => t.parts.length))
  for (let seq = 0; seq < rounds; seq += 1) {
    for (const t of tracks) {
      const part = t.parts[seq]
      if (!part) continue
      const res = await fetch(`${base}/api/sessions/${session.id}/tracks/${t.id}/chunks?seq=${seq}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: part })
      if (res.status !== 200) throw new Error(`chunk ${seq} of ${t.id} refused: ${res.status} ${await res.text()}`)
    }
  }
  for (const t of tracks) await call(`/api/sessions/${session.id}/tracks/${t.id}/end`, 'POST', { durationMs: seconds * 1000 })
  await call(`/api/sessions/${session.id}/control`, 'POST', { action: 'stop' })
  const saved = await call(`/api/sessions/${session.id}/save`, 'POST', { title, summary: 'A take recorded as MP4', durationMs: seconds * 1000, marks: [] })
  if (saved.status !== 200 && saved.status !== 201) throw new Error(`save refused: ${saved.status} ${JSON.stringify(saved.json)}`)
  return session.id as string
}

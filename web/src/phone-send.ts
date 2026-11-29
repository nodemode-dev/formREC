/**
 * "Send a video from this phone" on the phone page (issue #7): a screen recording already on the phone (iOS Control
 * Center, Android's recorder, the Photos or Files app) is sent to the computer over the same network and becomes a
 * recording in its library. It goes through the native apps' upload (src/features/phone/native.ts,
 * /phone/api/native/uploads) with the paired device's cookie, in order, a chunk at a time, so it needs no new route,
 * port or permission: an MP4 or MOV file (it must start with an ftyp box, as both do). No DOM.
 */

export const SEND_CHUNK = 8 * 1024 * 1024
const API = '/phone/api/native/uploads'

export type Poster = (path: string, body: Blob | string | undefined, json: boolean) => Promise<{ status: number; body: Record<string, unknown> }>

const post: Poster = async (path, body, json) => {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    ...(json ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...(body === undefined ? {} : { body }),
  })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

/** The title a sent video gets: its file name without the extension. */
export function titleOf(name: string): string {
  return (name.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim() || 'Phone recording').slice(0, 200)
}

/** Send the file; resolves with the new recording's title, or rejects with the computer's reason. */
export async function sendVideo(file: Blob & { name?: string }, onProgress: (fraction: number) => void, send: Poster = post): Promise<{ id: string; title: string }> {
  const title = titleOf(file.name ?? '')
  const made = await send(API, JSON.stringify({ mode: 'screen', source: 'other', title }), true)
  if (made.status !== 201 && made.status !== 200) throw new Error(String(made.body['error'] ?? `the computer refused (${made.status})`))
  const id = String(made.body['id'])
  for (let seq = 0, at = 0; at < file.size; seq += 1, at += SEND_CHUNK) {
    let reply = await send(`${API}/${id}/chunks?seq=${seq}`, file.slice(at, at + SEND_CHUNK), false).catch(() => undefined)
    // One retry after a dropped connection; a refusal (wrong format, too large) ends the upload.
    if (!reply || reply.status >= 500) reply = await send(`${API}/${id}/chunks?seq=${seq}`, file.slice(at, at + SEND_CHUNK), false)
    if (reply.status !== 200) {
      await send(`${API}/${id}/discard`, undefined, false).catch(() => undefined)
      throw new Error(String(reply.body['error'] ?? `the computer refused part ${seq + 1} (${reply.status})`))
    }
    onProgress(Math.min(1, (at + SEND_CHUNK) / file.size))
  }
  const done = await send(`${API}/${id}/complete`, JSON.stringify({ title }), true)
  if (done.status !== 200) throw new Error(String(done.body['error'] ?? `the computer could not make the recording (${done.status})`))
  return { id: String(done.body['id']), title: String(done.body['title'] ?? title) }
}

/**
 * What an extension token may do, as one pure table. The extension calls /api/extension/x/<rest>; scopeOf maps the
 * method and <rest> to the main API path it stands for, or refuses. Nothing else is reachable with an extension token:
 * not Settings, not /api/info, not a delete, not the guests' admin, not another feature's routes.
 *
 * - start studio sessions and upload to them (only sessions this browser started: `session` names the one to check);
 * - list recordings and read one (its details and its media, for the inline player);
 * - create a share link through the share feature (when present);
 * - read the camera bubble's layout;
 * - attach a bug report (console, failed requests, device) to a recording this browser recorded (bugreport.ts);
 * - attach the recorded tab's click positions to a recording this browser recorded (autozoom/clicks.ts).
 * - attach the tab's keystrokes (shortcuts and named keys) to a recording this browser recorded (keycast).
 */

export type Scope =
  | { kind: 'proxy'; method: 'GET' | 'POST'; path: string; session?: string; creates?: 'session'; stream?: boolean }
  | { kind: 'share'; recording: string }
  | { kind: 'bugreport'; recording: string }
  | { kind: 'clicks'; recording: string }
  | { kind: 'keys'; recording: string }
  | { kind: 'hello' }
  | { kind: 'bubble' }
  | { kind: 'refused'; status: 403 | 404; reason: string }

const ID = /^[a-z0-9][a-z0-9-]{0,119}$/
const TRACK = /^[a-z0-9][a-z0-9-]{0,40}$/
/** The media files the inline player may read: the main picture and the tracks, nothing a request names freely. */
export const EXT_MEDIA = /^(video\.webm|track-[a-z0-9][a-z0-9-]{0,40}\.(webm|mp4))$/

const refused = (reason: string, status: 403 | 404 = 403): Scope => ({ kind: 'refused', status, reason })

/** `rest` is the path after /api/extension/x/, already split on "/". */
export function scopeOf(method: string, rest: string[]): Scope {
  const enc = (s: string): string => encodeURIComponent(s)
  const [kind, id, sub, track, action, more] = rest
  if (rest.some((p) => p.length === 0 || p.length > 160)) return refused('bad path', 404)
  if (kind === 'hello' && rest.length === 1 && method === 'GET') return { kind: 'hello' }
  if (kind === 'bubble' && rest.length === 1 && method === 'GET') return { kind: 'bubble' }
  if (kind === 'sessions') {
    if (!id) return method === 'POST' ? { kind: 'proxy', method: 'POST', path: '/api/sessions', creates: 'session' } : refused('only starting a session is allowed here')
    if (!ID.test(id)) return refused('bad session id', 404)
    const base = `/api/sessions/${enc(id)}`
    if (!sub && method === 'GET') return { kind: 'proxy', method: 'GET', path: base, session: id }
    if (sub === 'control' && rest.length === 3 && method === 'POST') return { kind: 'proxy', method: 'POST', path: `${base}/control`, session: id }
    if (sub === 'save' && rest.length === 3 && method === 'POST') return { kind: 'proxy', method: 'POST', path: `${base}/save`, session: id }
    if (sub === 'tracks' && rest.length === 3 && method === 'POST') return { kind: 'proxy', method: 'POST', path: `${base}/tracks`, session: id }
    if (sub === 'tracks' && track && TRACK.test(track) && !more && method === 'POST') {
      if (action === 'chunks') return { kind: 'proxy', method: 'POST', path: `${base}/tracks/${enc(track)}/chunks`, session: id, stream: true }
      if (action === 'end') return { kind: 'proxy', method: 'POST', path: `${base}/tracks/${enc(track)}/end`, session: id }
    }
    return refused('the extension may start, drive and upload to its own sessions only')
  }
  if (kind === 'recordings') {
    if (!id && method === 'GET') return { kind: 'proxy', method: 'GET', path: '/api/recordings' }
    if (!id || !ID.test(id)) return refused('bad recording id', 404)
    if (!sub && method === 'GET') return { kind: 'proxy', method: 'GET', path: `/api/recordings/${enc(id)}` }
    if (sub === 'media' && track && EXT_MEDIA.test(track) && rest.length === 4 && method === 'GET') {
      return { kind: 'proxy', method: 'GET', path: `/api/recordings/${enc(id)}/${track}`, stream: true }
    }
    if (sub === 'share' && rest.length === 3 && method === 'POST') return { kind: 'share', recording: id }
    // Bug report mode: the take's console, failed requests and device, for a recording this browser recorded.
    if (sub === 'bugreport' && rest.length === 3 && method === 'POST') return { kind: 'bugreport', recording: id }
    // Click positions of the recorded tab, for automatic zoom (autozoom/clicks.ts): a recording this browser recorded.
    if (sub === 'clicks' && rest.length === 3 && method === 'POST') return { kind: 'clicks', recording: id }
    // Keystrokes: the shortcuts and named keys of the tab, for a recording this browser recorded (keycast/store.ts).
    if (sub === 'keys' && rest.length === 3 && method === 'POST') return { kind: 'keys', recording: id }
    return refused('the extension may list and play recordings, share them and attach a bug report, click positions or keystrokes to its own; nothing else')
  }
  return refused('outside what an extension token may do')
}

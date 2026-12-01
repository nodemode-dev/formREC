/**
 * FormRec's deep links, parsed by one pure function (no I/O): the desktop shell asks the running server
 * (GET /api/documents/deeplink?url=...) and the client and the MCP tools use the same function, so every caller agrees.
 *
 *   formrec://open?file=<absolute path to a .frec or a video>   import it, then show it        { action: 'open', file }
 *                                                              (?path= is read the same way)
 *   formrec://record?mode=screen|camera|audio                  the studio in that mode        { action: 'route', hash }
 *   formrec://record/meeting[?meeting=m-<16 hex>]              the Meeting layout, for a calendar event { action: 'route', hash }
 *   formrec://f/<recording id>[?t=<seconds>]                    a recording in the player      { action: 'route', hash }
 *   formrec://share/<share token>                              a share link, for the share feature's route
 *   formrec://library, formrec://home, formrec://demo/<id>     the library, Home, a demo
 *
 * Anything else, or anything malformed, is { action: 'none', error }: a link from a web page or another app is
 * untrusted, so the result is only ever a fixed hash shape or a file path that the import route checks again.
 */

export type DeepLink =
  | { action: 'route'; hash: string; target: 'record' | 'recording' | 'share' | 'library' | 'home' | 'demo'; id?: string; atMs?: number }
  | { action: 'open'; file: string }
  | { action: 'none'; error: string }

export const SCHEME = 'formrec'
const ID = /^[a-z0-9][a-z0-9-]{0,80}$/
const SHARE = /^[A-Za-z0-9_-]{1,128}$/
const MODES = new Set(['screen', 'camera', 'audio'])
/** What open?file= may name: a package or a video FormRec imports. */
export const OPENABLE = /\.(frec|webm|mp4|m4v|mov|wmv|avi)$/i

export function parseDeepLink(input: string): DeepLink {
  const none = (error: string): DeepLink => ({ action: 'none', error })
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096) return none('not a link')
  const m = /^formrec:(\/\/)?([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(input.trim())
  if (!m) return none('not a formrec:// link')
  const segments = (m[2] ?? '').split('/').filter((s) => s !== '')
  const query = new URLSearchParams(m[3] ? m[3].slice(1) : '')
  let decoded: string[]
  try {
    decoded = segments.map((s) => decodeURIComponent(s))
  } catch {
    return none('the link is not well formed')
  }
  const [head, ...rest] = decoded
  switch ((head ?? 'home').toLowerCase()) {
    case 'home':
      return rest.length === 0 ? { action: 'route', hash: '#/', target: 'home' } : none('home takes no path')
    case 'library':
      return rest.length === 0 ? { action: 'route', hash: '#/library', target: 'library' } : none('library takes no path')
    case 'record': {
      const mode = query.get('mode')
      if (rest.length === 1 && rest[0] === 'meeting') {
        // The Meeting layout (integrations calendar.ts), optionally for one calendar event: formrec://record/meeting?meeting=m-<16 hex>.
        const meeting = query.get('meeting')
        if (meeting === null) return { action: 'route', hash: '#/record/meeting', target: 'record' }
        return /^m-[a-f0-9]{16}$/.test(meeting) ? { action: 'route', hash: `#/record/meeting?meeting=${meeting}`, target: 'record', id: meeting } : none('not a meeting id')
      }
      if (rest.length > 0) return none('record takes no path')
      if (mode === null) return { action: 'route', hash: '#/record', target: 'record' }
      return MODES.has(mode) ? { action: 'route', hash: `#/record?mode=${mode}`, target: 'record' } : none(`unknown recording mode: ${mode}`)
    }
    case 'f': {
      const id = rest[0]
      if (rest.length !== 1 || !id || !ID.test(id)) return none('not a recording id')
      const t = query.get('t')
      const seconds = t === null ? undefined : Number(t)
      if (seconds !== undefined && !(Number.isFinite(seconds) && seconds >= 0 && seconds < 86_400 * 7)) return none('t is not a time in seconds')
      return { action: 'route', hash: `#/f/${id}`, target: 'recording', id, ...(seconds === undefined ? {} : { atMs: Math.round(seconds * 1000) }) }
    }
    case 'demo': {
      const id = rest[0]
      return rest.length === 1 && id && ID.test(id) ? { action: 'route', hash: `#/demo/${id}`, target: 'demo', id } : none('not a demo id')
    }
    case 'share': {
      if (rest.length < 1 || rest.length > 4 || !rest.every((s) => SHARE.test(s))) return none('not a share link')
      return { action: 'route', hash: `#/share/${rest.join('/')}`, target: 'share', id: rest.join('/') }
    }
    case 'open': {
      // ?file= is the form; ?path= is what desktop builds before 0.4.0 emitted, read the same way.
      const file = query.get('file') ?? query.get('path')
      if (rest.length > 0 || !file) return none('open needs ?file=<path>')
      if (/[\0\r\n]/.test(file)) return none('the file path is not well formed')
      const absolute = file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file) || file.startsWith('\\\\')
      if (!absolute) return none('open needs an absolute file path')
      if (!OPENABLE.test(file)) return none('FormREC opens .frec packages and .webm, .mp4, .m4v, .mov, .wmv or .avi videos')
      return { action: 'open', file }
    }
    default:
      return none(`unknown link: ${head}`)
  }
}

/** The link for a recording, the form other apps and agents pass around. */
export function recordingLink(id: string): string {
  return `${SCHEME}://f/${id}`
}

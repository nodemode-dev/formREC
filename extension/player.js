/*
 * The inline player inside a link card (content/sites.js frames this page in place of a FormRec link).
 * A link to the player on this computer (http://127.0.0.1:<port>/#/f/<id>) plays here through the extension's scoped
 * media route; a share link shows its share page, which is made to be viewed by anyone the link was given to.
 */
import { mediaUrl, pairing, x } from './lib/client.js'

const $ = (s) => document.querySelector(s)
const params = new URLSearchParams(location.search)

function message(text) {
  $('[data-player-video]').hidden = true
  const m = $('[data-player-msg]')
  m.textContent = text
  m.hidden = false
}

function openLink(href) {
  if (!/^https?:\/\//.test(href)) return
  const a = $('[data-player-open]')
  a.href = href
  a.hidden = false
}

/** The picture to play: the recording's main video, else its screen track, else its camera track, else any. */
export function mainFile(rec) {
  if (rec.video) return rec.video
  const tracks = rec.tracks ?? []
  return (tracks.find((t) => t.kind === 'screen') ?? tracks.find((t) => t.kind === 'camera') ?? tracks[0])?.file
}

async function local() {
  const id = params.get('id') ?? ''
  const port = Number(params.get('port'))
  openLink(`http://127.0.0.1:${port}/#/f/${encodeURIComponent(id)}`)
  const p = await pairing()
  if (!p) return message('Pair the FormREC extension to play this here.')
  if (p.port !== port) return message('This recording is on another FormREC.')
  try {
    const rec = await x(p, `recordings/${encodeURIComponent(id)}`)
    $('[data-player-title]').textContent = rec.title
    const file = mainFile(rec)
    if (!file) return message('This recording has no picture to play.')
    $('[data-player-video]').src = mediaUrl(p, id, file)
  } catch (error) {
    message(error.status === 404 ? 'This recording is not in your FormREC library.' : error.message)
  }
}

function share() {
  const url = params.get('url') ?? ''
  if (!/^https?:\/\//.test(url)) return message('Not a FormREC link.')
  openLink(url)
  $('[data-player-title]').textContent = 'FormREC recording'
  $('[data-player-video]').hidden = true
  const frame = $('[data-player-frame]')
  frame.src = url
  frame.hidden = false
}

if (params.get('kind') === 'share') share()
else void local()

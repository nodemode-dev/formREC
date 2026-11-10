/**
 * A playlist played in order (#/playlist/<id>): one 16:9 picture and the ordered list beside it; when a recording
 * ends the next one starts. The list is drawn once; the playing row is marked with aria-current in place.
 */
import { api, type Recording } from './api.js'
import { h } from './dom.js'
import { icon, length } from './view-kit.js'
import { libIcon } from './library-icons.js'
import { libraryApi } from './library-model.js'
import { setText } from './library-keyed.js'

function mainFile(rec: Recording): string | undefined {
  return rec.video ?? rec.tracks?.find((t) => t.kind !== 'mic')?.file ?? rec.tracks?.[0]?.file
}

export async function playlistView(id: string): Promise<HTMLElement> {
  const [ov, list] = await Promise.all([libraryApi.overview(), api.list()])
  const playlist = ov.playlists.find((p) => p.id === id)
  if (!playlist) throw new Error(`no playlist ${id}`)
  const byId = new Map(list.map((r) => [r.id, r]))
  const items = playlist.items.map((i) => byId.get(i)).filter((r): r is Recording => r !== undefined && mainFile(r) !== undefined)
  const video = h('video', { controls: true, playsinline: true, preload: 'metadata', 'data-playlist-video': '' }) as HTMLVideoElement
  const now = h('strong', { class: 'lib-pl-now', 'data-playlist-now': '' }, '')
  const rows = items.map((r, i) => h('button', { type: 'button', class: 'lib-pl-item', 'data-playlist-item': r.id },
    h('span', { class: 'lib-pl-n' }, String(i + 1)), h('span', { class: 'lib-pl-title' }, r.title), h('span', { class: 'lib-pl-len' }, length(r.durationMs))))
  let at = 0
  const play = (i: number, start: boolean): void => {
    const r = items[i]
    if (!r) return
    at = i
    video.src = api.media(r.id, mainFile(r)!)
    setText(now, `${i + 1} of ${items.length}: ${r.title}`)
    rows.forEach((row, n) => (n === i ? row.setAttribute('aria-current', 'true') : row.removeAttribute('aria-current')))
    void libraryApi.post(`history/${r.id}`).catch(() => undefined)
    if (start) void video.play().catch(() => undefined)
  }
  video.addEventListener('ended', () => { if (at + 1 < items.length) play(at + 1, true) })
  for (const [i, row] of rows.entries()) row.addEventListener('click', () => play(i, true))
  if (items.length > 0) play(0, false)
  return h('section', { class: 'rv rv-player lib-playlist', 'data-view': 'playlist', 'data-playlist': playlist.id },
    h('header', { class: 'rv-viewhead' },
      h('div', {}, h('h1', {}, playlist.name), h('p', { class: 'rv-sub' }, playlist.description || `${items.length} recordings, played in order.`)),
      h('a', { class: 'rv-btn', href: '#/library' }, icon('back', 14), 'Library')),
    h('div', { class: 'lib-pl-grid' },
      h('div', { class: 'lib-pl-main' }, h('div', { class: 'lib-pl-stage' }, video), now),
      h('aside', { class: 'rv-panel lib-pl-list', 'data-playlist-list': '' },
        h('header', { class: 'rv-panel-head' }, libIcon('playlist', 14), h('span', { class: 'rv-panel-title' }, 'Up next')),
        h('div', { class: 'rv-panel-body' }, ...(rows.length ? rows : [h('p', { class: 'rv-hint' }, 'This playlist has no recordings yet.')])))))
}

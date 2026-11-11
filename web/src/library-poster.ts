/**
 * A recording's picture on a card (P-11), shared by the library's cards and Home's Recent cards: the poster the edit
 * feature makes on every save (edit-thumb.png) when the recording has one, else the main video's frame at half a
 * second, over the kind icon. The box has a fixed 16:9 shape and the picture is absolutely placed inside it, so a
 * picture that arrives late, or a poster that fails and falls back to the video frame, never moves anything.
 */
import { api, type Recording } from './api.js'
import { h } from './dom.js'
import { icon, length, type IconName } from './view-kit.js'

export const POSTER = 'edit-thumb.png'

/** The kind icon for a recording with no picture, or behind one that is loading. */
export function kindIcon(f: Recording): IconName {
  if (f.source === 'agent' || f.mode === 'walkthrough') return 'agent'
  if (f.mode === 'audio') return 'mic'
  if (f.mode === 'screen') return 'screen'
  return 'camera'
}

/** The poster's URL, versioned by its modification time so a new poster is never hidden by a cached one. */
export function posterUrl(id: string, version: number): string {
  return `${api.media(id, POSTER)}&v=${encodeURIComponent(String(version))}`
}

/** The main video's frame, for a recording without a poster (or when the poster fails to load). */
function frame(f: Recording): HTMLVideoElement | undefined {
  const file = f.video ?? (f.source === 'agent' ? 'video.webm' : undefined)
  if (!file) return undefined
  const video = h('video', { preload: 'metadata', muted: true, playsinline: true, tabindex: '-1', 'aria-hidden': 'true', src: `${api.media(f.id, file)}#t=0.5` }) as HTMLVideoElement
  video.muted = true
  return video
}

/**
 * The picture box. `poster` is the poster's version from GET /api/library/posters (or the library overview), undefined
 * when the recording has none. `withLength` adds the length badge.
 */
export function thumb(f: Recording, poster: number | undefined, withLength = true): HTMLElement {
  const box = h('span', { class: 'rv-thumb', 'data-thumb': f.mode ?? f.source }, h('span', { class: 'rv-thumb-kind' }, icon(kindIcon(f), 28)))
  if (poster !== undefined) {
    const img = h('img', { class: 'rv-thumb-poster', src: posterUrl(f.id, poster), alt: '', width: '640', height: '360', decoding: 'async', loading: 'lazy', 'data-thumb-poster': '' }) as HTMLImageElement
    img.addEventListener('error', () => {
      const video = frame(f)
      if (video) img.replaceWith(video)
      else img.remove()
    }, { once: true })
    box.append(img)
  } else {
    const video = frame(f)
    if (video) box.append(video)
  }
  if (withLength) box.append(h('span', { class: 'rv-thumb-len' }, length(f.durationMs)))
  return box
}

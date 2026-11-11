/**
 * Keystrokes on a share page or an embed: the server drew the layer's box in the first frame only when the owner turned
 * keystrokes on for the recording (src/features/share/page.ts keycastBox); this fills it. It asks the share's own media
 * route for the keys (media/keys.json, behind the share's password or email gate like the video) and draws them with the
 * same code as the app's player (keycast-view.ts), following the page's video.
 */
import { KeycastStage, type KeycastData } from './keycast-view.js'

export async function mountKeycast(layer: HTMLElement, video: HTMLVideoElement): Promise<KeycastStage | undefined> {
  const base = layer.dataset['svKcSrc']
  if (!base) return undefined
  let data: KeycastData
  try {
    const res = await fetch(`${base}keys.json`, { credentials: 'same-origin' })
    if (!res.ok) return undefined
    data = (await res.json()) as KeycastData
  } catch {
    return undefined
  }
  const stage = new KeycastStage(layer, () => video.currentTime * 1000, () => !video.paused && !video.ended)
  stage.load(data)
  stage.attach(video)
  return stage
}

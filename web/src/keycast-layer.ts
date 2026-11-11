/**
 * The player's keystrokes layer (registered by web/src/features/keycast.ts) and the calls both it and the Keys panel
 * make to /api/keycast/:id. The layer is in the picture's first frame (hidden, absolutely placed) and only unhides once
 * the recording's keys arrive; when the Keys panel changes a choice it announces the new state on `window` and the layer
 * redraws in place, so nothing is redrawn and nothing moves.
 */
import { token } from './api.js'
import type { PlayerContext } from './features/registry.js'
import { keycastBox, KeycastStage } from './keycast-view.js'
import type { KeyEvent, KeycastPrefs } from './keycast-math.js'

export interface KeycastState {
  id: string
  keys: KeyEvent[]
  source: 'runner' | 'extension' | 'none'
  prefs: KeycastPrefs
  share: boolean
}

export const CHANGED = 'formrec:keycast'

const headers = (): Record<string, string> => ({ Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' })

export async function loadKeycast(id: string, signal?: AbortSignal): Promise<KeycastState> {
  const res = await fetch(`/api/keycast/${encodeURIComponent(id)}`, { headers: headers(), signal })
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText)
  return (await res.json()) as KeycastState
}

export async function changeKeycast(id: string, patch: Partial<KeycastPrefs> & { share?: boolean }): Promise<KeycastState> {
  const res = await fetch(`/api/keycast/${encodeURIComponent(id)}`, { method: 'PUT', headers: headers(), body: JSON.stringify(patch) })
  const body = (await res.json().catch(() => ({}))) as KeycastState & { error?: string | string[] }
  if (!res.ok) throw new Error(Array.isArray(body.error) ? body.error.join('; ') : (body.error ?? res.statusText))
  window.dispatchEvent(new CustomEvent<KeycastState>(CHANGED, { detail: body }))
  return body
}

export function keycastLayer(ctx: PlayerContext): HTMLElement | null {
  if (ctx.demo) return null
  const layer = keycastBox()
  const stage = new KeycastStage(layer, () => ctx.now(), () => Boolean(ctx.video && !ctx.video.paused && !ctx.video.ended))
  const draw = (state: KeycastState): void => stage.load({ keys: state.keys, prefs: state.prefs })
  ctx.onTime(() => stage.update())
  if (ctx.video) stage.attach(ctx.video, ctx.signal)
  window.addEventListener(CHANGED, (e) => {
    const state = (e as CustomEvent<KeycastState>).detail
    if (state.id === ctx.rec.id) draw(state)
  }, { signal: ctx.signal })
  void loadKeycast(ctx.rec.id, ctx.signal).then(draw, () => undefined)
  return layer
}

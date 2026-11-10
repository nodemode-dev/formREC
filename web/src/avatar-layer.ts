/**
 * The synthetic avatar over the player's picture (Loom R2-45, the honest local kind): a drawn face in the top right
 * corner whose mouth opens with the AI voice-over, labelled "Synthetic avatar, synthesised voice". The voice-over plays
 * from the recording's start, in step with the player (play, pause, seek). Registered as a stage layer by
 * web/src/features/ai.ts; turned on and off from the recording's More menu.
 *
 * Zero layout shift: the layer is absolutely positioned over the stage and exists (hidden) in the first frame; ai.json
 * only unhides it and fills the mouth. It is the player's drawing only: exports and share pages do not carry it.
 */
import { token } from './api.js'
import { h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { avatarReady, levelAt, mouthShape, type AvatarData } from './avatar-logic.js'

const NS = 'http://www.w3.org/2000/svg'

function svg(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  return el
}

/** The face: a head, two eyes and a mouth (the one part that moves). currentColor, so it follows the theme tokens. */
function face(): { root: SVGSVGElement; mouth: SVGElement } {
  const root = svg('svg', { viewBox: '0 0 100 100', width: '100%', height: '100%', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '3' }) as SVGSVGElement
  root.append(
    svg('circle', { cx: '50', cy: '50', r: '44', class: 'avatar-head' }),
    svg('circle', { cx: '35', cy: '40', r: '4', fill: 'currentColor', stroke: 'none' }),
    svg('circle', { cx: '65', cy: '40', r: '4', fill: 'currentColor', stroke: 'none' }),
  )
  const mouth = svg('ellipse', { cx: '50', cy: '68', rx: '11', ry: '1.2', fill: 'currentColor', stroke: 'none', 'data-avatar-mouth': '0' })
  root.append(mouth)
  return { root, mouth }
}

export function avatarLayer(ctx: PlayerContext): HTMLElement | null {
  if (ctx.demo) return null
  const { root: drawing, mouth } = face()
  const audio = h('audio', { preload: 'none', 'data-avatar-voice': '' }) as HTMLAudioElement
  const layer = h('div', { class: 'avatar-layer', 'data-avatar': '', hidden: true, role: 'img', 'aria-label': 'Synthetic avatar speaking the synthesised voice-over' },
    h('div', { class: 'avatar-face' }, drawing),
    h('span', { class: 'avatar-label', 'data-avatar-label': '' }, 'Synthetic avatar, synthesised voice'),
    audio)
  let data: AvatarData | null = null
  let shown = -1

  const showLevel = (level: number): void => {
    if (level === shown) return
    shown = level
    const m = mouthShape(level)
    mouth.setAttribute('rx', String(m.rx))
    mouth.setAttribute('ry', String(m.ry))
    mouth.setAttribute('data-avatar-mouth', String(level))
  }

  // The voice follows the player: its clock is the recording's, from 0.
  const follow = (ms: number): void => {
    if (!data) return
    showLevel(audio.paused || audio.ended ? 0 : levelAt(data, audio.currentTime * 1000))
    if (!ctx.video || ctx.video.paused) return
    const want = ms / 1000
    if (Number.isFinite(audio.duration) && want >= audio.duration) return
    if (Math.abs(audio.currentTime - want) > 0.3) audio.currentTime = want
    if (audio.paused) void audio.play().catch(() => undefined)
  }
  ctx.onTime(follow)
  ctx.video?.addEventListener('pause', () => { audio.pause(); showLevel(0) }, { signal: ctx.signal })
  ctx.video?.addEventListener('play', () => follow(ctx.now()), { signal: ctx.signal })
  // Smooth mouth while the voice plays (onTime is only about four times a second).
  let raf = 0
  const tick = (): void => {
    if (data && !audio.paused) showLevel(levelAt(data, audio.currentTime * 1000))
    raf = requestAnimationFrame(tick)
  }
  ctx.signal.addEventListener('abort', () => { cancelAnimationFrame(raf); audio.pause() })

  void fetch(`/api/ai/recordings/${encodeURIComponent(ctx.rec.id)}`, { headers: { Authorization: `Bearer ${token()}` }, signal: ctx.signal })
    .then((r) => (r.ok ? r.json() : null))
    .then((file: { avatar?: AvatarData; voice?: { file: string; at: string } } | null) => {
      if (!file || !avatarReady(file)) return
      data = file.avatar!
      const src = ctx.src(file.voice!.file)
      audio.src = `${src}${src.includes('?') ? '&' : '?'}v=${encodeURIComponent(file.voice!.at)}`
      showLevel(0)
      layer.hidden = false
      raf = requestAnimationFrame(tick)
    }, () => undefined)
  return layer
}

/** The More menu's toggle: on (made from the current voice-over) or off. */
export async function toggleAvatar(id: string): Promise<string> {
  const headers = { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }
  const current = (await (await fetch(`/api/ai/recordings/${encodeURIComponent(id)}`, { headers })).json().catch(() => ({}))) as { avatar?: AvatarData; voice?: { at: string } }
  const on = !avatarReady(current)
  const res = await fetch(`/api/ai/recordings/${encodeURIComponent(id)}/avatar`, { method: 'POST', headers, body: JSON.stringify({ on }) })
  const out = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(out.error ?? res.statusText)
  return on ? 'The synthetic avatar is on: it speaks the voice-over over the picture, labelled as synthetic.' : 'The avatar is off.'
}

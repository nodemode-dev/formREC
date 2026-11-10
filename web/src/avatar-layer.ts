/**
 * The AI avatar over the player's picture (Loom R2-45): drawn where the camera bubble would be (the recording's bubble
 * layout, effects.json), in the look chosen in Settings, AI (a drawn face, or the person's photo as a 2D puppet), its
 * lips following the voice-over (web/src/avatar-visemes.ts), blinking, breathing and moving its head with the speech
 * (avatar-motion.ts), and labelled "AI avatar" in every frame. Registered as a stage layer by web/src/features/ai.ts;
 * turned on and off from the recording's More menu.
 *
 * The voice-over is one of the recording's audio tracks when it could be made one (the player syncs it with the
 * others); otherwise this layer plays ai-voice.wav itself, in step with the player (play, pause, seek). Reduced motion is
 * respected (avatar-render.ts). Zero layout shift: the layer is absolutely positioned over the stage and exists (hidden)
 * in the first frame; ai.json only unhides it, places it and draws the face.
 */
import { token } from './api.js'
import { h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { avatarReady, placeBox, stageData, type AvatarData, type AvatarView } from './avatar-logic.js'
import { AvatarStage, LABEL } from './avatar-render.js'

export function avatarLayer(ctx: PlayerContext): HTMLElement | null {
  if (ctx.demo) return null
  const audio = h('audio', { preload: 'none', 'data-avatar-voice': '' }) as HTMLAudioElement
  const layer = h('div', { class: 'avatar-layer', 'data-avatar': '', 'data-avatar-look': 'classic', hidden: true, role: 'img', 'aria-label': 'AI avatar speaking an AI voice-over' },
    h('div', { class: 'avatar-face', 'data-avatar-face': '' }),
    h('span', { class: 'avatar-label', 'data-avatar-label': '' }, LABEL),
    audio)
  let stage: AvatarStage | undefined
  let own = false
  const playing = (): boolean => Boolean(ctx.video && !ctx.video.paused && !ctx.video.ended)

  // An own voice follows the player: its clock is the recording's, from 0.
  const follow = (ms: number): void => {
    if (!own || !ctx.video || ctx.video.paused) return
    const want = ms / 1000
    if (Number.isFinite(audio.duration) && want >= audio.duration) return
    if (Math.abs(audio.currentTime - want) > 0.3) audio.currentTime = want
    if (audio.paused) void audio.play().catch(() => undefined)
  }
  ctx.onTime(follow)
  ctx.video?.addEventListener('pause', () => audio.pause(), { signal: ctx.signal })
  ctx.video?.addEventListener('play', () => follow(ctx.now()), { signal: ctx.signal })
  ctx.signal.addEventListener('abort', () => { stage?.destroy(); audio.pause() })

  const headers = { Authorization: `Bearer ${token()}` }
  void fetch(`/api/ai/recordings/${encodeURIComponent(ctx.rec.id)}/avatar`, { headers, signal: ctx.signal })
    .then((r) => (r.ok ? r.json() : null))
    .then((out: { avatar?: AvatarView | null } | null) => {
      const view = out?.avatar
      if (!view) return
      placeBox(layer, view)
      const photo = view.photoFile ? ctx.src(view.photoFile) : undefined
      stage = new AvatarStage(layer, stageData(view, photo), () => ctx.now(), playing)
      if (view.ownVoice) {
        own = true
        const src = ctx.src('ai-voice.wav')
        audio.src = `${src}${src.includes('?') ? '&' : '?'}v=${encodeURIComponent(String(view.seed))}`
      }
      layer.hidden = false
      stage.start()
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
  return on ? 'The AI avatar is on: it speaks the voice-over over the picture, labelled "AI avatar". Share pages and MP4 exports carry it too.' : 'The avatar is off.'
}

/**
 * The AI avatar on a share page or an embed (Loom R2-45): the server drew its box in the first frame, labelled "AI avatar"
 * (src/features/share/page.ts avatarBox); this fills it. It asks the share's own media route for what to draw
 * (media/avatar.json, behind the share's password or email gate like the video), draws the face from the lip sync, and
 * keeps the voice-over (media/avatar-voice) in step with the page's video: play, pause, seek, speed and volume.
 * The avatar follows the picture's clock, so it blinks, breathes and moves its head with the speech wherever the viewer
 * scrubs. Reduced motion is respected by the drawing (avatar-render.ts).
 */
import { placeBox, stageData, type AvatarView } from './avatar-logic.js'
import { AvatarStage } from './avatar-render.js'

export async function mountAvatar(layer: HTMLElement, video: HTMLVideoElement): Promise<AvatarStage | undefined> {
  const base = layer.dataset['svAvatarSrc']
  if (!base) return undefined
  let view: AvatarView
  try {
    const res = await fetch(`${base}avatar.json`, { credentials: 'same-origin' })
    if (!res.ok) return undefined
    view = (await res.json()) as AvatarView
  } catch {
    return undefined
  }
  placeBox(layer, view)
  const stage = new AvatarStage(layer, stageData(view, view.photo ? `${base}avatar-photo` : undefined), () => video.currentTime * 1000, () => !video.paused && !video.ended)
  const audio = layer.querySelector<HTMLAudioElement>('audio[data-avatar-voice]')
  if (audio && view.ownVoice) {
    audio.src = `${base}avatar-voice`
    const sync = (): void => {
      audio.playbackRate = video.playbackRate
      audio.volume = video.volume
      audio.muted = video.muted
      const want = video.currentTime
      if (Number.isFinite(audio.duration) && want >= audio.duration) { audio.pause(); return }
      if (Math.abs(audio.currentTime - want) > 0.25) audio.currentTime = want
      if (!video.paused && audio.paused) void audio.play().catch(() => undefined)
    }
    video.addEventListener('play', sync)
    video.addEventListener('seeked', sync)
    video.addEventListener('ratechange', sync)
    video.addEventListener('volumechange', sync)
    video.addEventListener('timeupdate', () => { if (!video.paused) sync() })
    video.addEventListener('pause', () => audio.pause())
    video.addEventListener('ended', () => audio.pause())
    video.addEventListener('waiting', () => audio.pause())
  }
  stage.start()
  return stage
}

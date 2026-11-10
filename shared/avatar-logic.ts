/**
 * The AI avatar's client logic, without the DOM: the data the server sends a page (`AvatarView`, from
 * src/features/ai/avatar-view.ts, in the owner's API and in the share listener's media route), the legacy loudness
 * levels of ai.json before 0.5.0 (levelAt, mouthShape), and the box the avatar sits in.
 */
import { fromLevels } from './avatar-visemes.js'
import type { Look } from './avatar-draw.js'
import type { Landmarks } from './avatar-draw.js'

/** A photo for the photo look: where the page fetches it from, and where its eyes and mouth are. */
export interface PhotoSource { src: string; landmarks?: Landmarks }

/** What the avatar's drawing needs (avatar-render.ts AvatarStage). */
export interface StageData {
  look: Look | 'photo'
  seed: number
  durationMs: number
  /** The encoded viseme track (avatar-visemes.ts). */
  visemes: string
  photo?: PhotoSource
}

export interface AvatarData { on: boolean; fps: number; levels: string; voiceAt: string; at: string; visemes?: string; look?: Look | 'photo'; seed?: number }

/** What a page needs to draw the avatar of one recording. */
export interface AvatarView {
  look: Look | 'photo'
  seed: number
  durationMs: number
  /** The encoded viseme track, 10 ms a character. */
  visemes: string
  /** The bubble's shape (circle, rounded, square, portrait). */
  shape: string
  /** The bubble's box as CSS custom property values (effects' bubble geometry on a 16:9 picture). */
  box: { w: string; h: string; tx: string; ty: string }
  /** Whether a photo is kept for the photo look, and where its eyes and mouth are. */
  photo: boolean
  /** The photo's file in the recording's folder (ai-avatar-photo.jpg, .png or .webp) when `photo` is true. */
  photoFile?: string
  landmarks?: Landmarks
  /** True when the voice-over is not already one of the recording's tracks, so the layer plays it itself. */
  ownVoice: boolean
  /** The picture served is an export that already has the avatar drawn in: the layer is not drawn over it. */
  inVideo?: boolean
}

/** The level at ms into the voice-over; closed before it starts and after it ends. */
export function levelAt(a: Pick<AvatarData, 'fps' | 'levels'>, ms: number): number {
  if (!(ms >= 0)) return 0
  const i = Math.floor((ms / 1000) * a.fps)
  const c = a.levels.charCodeAt(i) - 48
  return c >= 0 && c <= 3 ? c : 0
}

/** The mouth for a level: an ellipse's half-width and half-height in the face's 100x100 box. */
export function mouthShape(level: number): { rx: number; ry: number } {
  return [{ rx: 11, ry: 1.2 }, { rx: 10, ry: 3.5 }, { rx: 11, ry: 6.5 }, { rx: 12, ry: 9.5 }][Math.max(0, Math.min(3, Math.round(level)))]!
}

/** True when the avatar should be drawn: turned on, with levels made from the current voice-over. */
export function avatarReady(file: { avatar?: AvatarData; voice?: { at: string } }): boolean {
  return Boolean(file.avatar?.on && file.voice && file.avatar.voiceAt === file.voice.at && file.avatar.levels.length > 0)
}

/** The drawing data of a view; photo sources are given by the page (they depend on where it fetches from). */
export function stageData(view: AvatarView, photoSrc?: string): StageData {
  return {
    look: view.look === 'photo' && !photoSrc ? 'classic' : view.look,
    seed: view.seed,
    durationMs: view.durationMs,
    visemes: view.visemes,
    ...(view.look === 'photo' && photoSrc ? { photo: { src: photoSrc, ...(view.landmarks ? { landmarks: view.landmarks } : {}) } } : {}),
  }
}

/** A view for the legacy data (loudness levels only, ai.json from 0.4.0): every sound is an open mouth of its loudness. */
export function legacyVisemes(a: Pick<AvatarData, 'fps' | 'levels'>): string {
  return fromLevels(a.levels, a.fps)
}

export interface BoxTarget { dataset: DOMStringMap; style: { setProperty(name: string, value: string): void } }

/** Place the layer where the camera bubble would be: effects' geometry as custom properties (the CSSOM, never a style attribute). */
export function placeBox(layer: BoxTarget, view: Pick<AvatarView, 'box' | 'shape'>): void {
  layer.style.setProperty('--fx-w', view.box.w)
  layer.style.setProperty('--fx-h', view.box.h)
  layer.style.setProperty('--fx-tx', view.box.tx)
  layer.style.setProperty('--fx-ty', view.box.ty)
  layer.dataset['avatarShape'] = view.shape
}

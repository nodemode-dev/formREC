/**
 * What a page needs to draw one recording's AI avatar (web/src/avatar-logic.ts AvatarView): the viseme track, the look,
 * the seed that makes it blink the same way every time, the box where the camera bubble would be (effects' bubble
 * geometry for this recording, as CSS custom property values) and, for the photo look, the photo's name and landmarks.
 * Used by the owner's API (GET /api/ai/recordings/:id/avatar), by the share listener (media/avatar.json, behind the
 * share's own gate) and by the exporter. Data only: nothing here draws.
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { seedOf } from '../../../web/src/avatar-motion.js'
import { bubbleVars, DEFAULT_BUBBLE } from '../../../web/src/effects-layout.js'
import { legacyVisemes, type AvatarView } from '../../../web/src/avatar-logic.js'
import { EffectsSchema } from '../effects/schema.js'
import { AiFileSchema, type AiFile } from './schema.js'

export const PHOTO_FILES = ['ai-avatar-photo.jpg', 'ai-avatar-photo.png', 'ai-avatar-photo.webp'] as const

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

/** The recording's bubble layout (effects.json), or the default bubble. */
export async function bubbleOf(library: Library, id: string): Promise<typeof DEFAULT_BUBBLE> {
  const raw = await readJson(path.join(library.folder(id), 'effects.json'))
  const parsed = raw === undefined ? undefined : EffectsSchema.safeParse(raw)
  return parsed?.success ? (parsed.data.bubble as typeof DEFAULT_BUBBLE) : DEFAULT_BUBBLE
}

export async function aiFile(library: Library, id: string): Promise<AiFile | undefined> {
  const raw = await readJson(path.join(library.folder(id), 'ai.json'))
  const parsed = raw === undefined ? undefined : AiFileSchema.safeParse(raw)
  return parsed?.success ? parsed.data : undefined
}

/** True when the avatar is on and made from the current voice-over. */
export function avatarOn(file: AiFile | undefined): file is AiFile & { avatar: NonNullable<AiFile['avatar']>; voice: NonNullable<AiFile['voice']> } {
  return Boolean(file?.avatar?.on && file.voice && file.avatar.voiceAt === file.voice.at && (file.avatar.visemes || file.avatar.levels.length > 0))
}

/** The avatar's view of a recording, or undefined when it has none turned on. */
export async function avatarView(library: Library, rec: Recording, file?: AiFile): Promise<AvatarView | undefined> {
  const ai = file ?? (await aiFile(library, rec.id))
  if (!avatarOn(ai)) return undefined
  const bubble = await bubbleOf(library, rec.id)
  const names = await readdir(library.folder(rec.id)).catch(() => [] as string[])
  const photo = ai.avatar.photo && names.includes(ai.avatar.photo.file) ? ai.avatar.photo : undefined
  const vars = bubbleVars(bubble, 16 / 9)
  const look = ai.avatar.look === 'photo' && !photo ? 'classic' : (ai.avatar.look ?? 'classic')
  return {
    look,
    seed: ai.avatar.seed ?? seedOf(rec.id),
    durationMs: Math.max(rec.durationMs, Math.round((ai.avatar.visemes?.length ?? 0) * 10)),
    visemes: ai.avatar.visemes ?? legacyVisemes(ai.avatar),
    shape: bubble.shape,
    box: { w: vars['--fx-w']!, h: vars['--fx-h']!, tx: vars['--fx-tx']!, ty: vars['--fx-ty']! },
    photo: Boolean(photo),
    ...(photo ? { photoFile: photo.file, landmarks: photo.landmarks } : {}),
    ownVoice: !ai.voice.track,
  }
}

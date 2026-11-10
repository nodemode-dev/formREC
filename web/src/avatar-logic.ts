/**
 * The synthetic avatar's client logic, without the DOM: which mouth-open level (0 closed .. 3 wide) the face shows at a
 * moment of the voice-over, and the mouth's shape for each level. The levels come from the voice's loudness, measured
 * by the server (src/features/ai/avatar.ts) and kept in ai.json.
 */

export interface AvatarData { on: boolean; fps: number; levels: string; voiceAt: string; at: string }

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

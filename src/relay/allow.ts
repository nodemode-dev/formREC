/**
 * What may be pushed to a relay: exactly the files a share page serves or reads, by name, with a size cap each.
 * Anything else (the walkthrough, the separate tracks, effects and edit state, AI output, the share events) never
 * leaves the computer. The names mirror src/features/share/content.ts (poster, GIF, MP4, captions, transcript, the
 * avatar's files, the interactive demo and its step pictures) and the renditions contract in DEV_PLAN.md (share-<height>.mp4 and share-renditions.json). A share
 * page on the relay reads the same files the LAN listener does, so the per-video settings (workspace.json) go too.
 */
const MB = 1024 * 1024
const GB = 1024 * MB

interface Rule {
  test: RegExp
  max: number
}

const STATIC_RULES: Rule[] = [
  { test: /^(recording|share|engage|share-renditions)\.json$/, max: 4 * MB },
  // The per-video settings the page reads (speed, downloads, comments, reactions, view counts, branded player, GIF
  // thumbnail, transcript shown, Noise filter): workspace/video-settings.ts, as the owner's workspace resolved them.
  { test: /^workspace\.json$/, max: 64 * 1024 },
  // The AI avatar (ai feature): what the page draws it from, computed on the owner's computer (share/content.ts
  // avatarFiles), its voice and its photo. Not ai.json, which holds every AI output.
  { test: /^share-avatar\.json$/, max: 4 * MB },
  { test: /^(track-ai-voice\.webm|ai-voice\.wav)$/, max: 400 * MB },
  { test: /^ai-avatar-photo\.(jpg|png|webp)$/, max: 16 * MB },
  { test: /^transcripts\.json$/, max: 32 * MB },
  { test: /^(captions|chapters)\.vtt$/, max: 8 * MB },
  { test: /^transcript(-[a-z]{2,3}(-[a-z0-9]{2,8})?)?\.vtt$/, max: 8 * MB },
  { test: /^(edit-thumb|documents-poster)\.png$/, max: 16 * MB },
  // The interactive demo (interactive feature): the demo with only its shown steps, and those steps' pictures.
  { test: /^interactive\.json$/, max: 4 * MB },
  // Keystrokes (keycast): the owner's choices and a browser's keys, only for a recording whose layer is on for viewers.
  { test: /^keycast\.json$/, max: 1 * MB },
  { test: /^interactive-[1-9][0-9]?\.(webp|png)$/, max: 16 * MB },
  { test: /^share-poster\.jpg$/, max: 16 * MB },
  { test: /^share-preview\.gif$/, max: 64 * MB },
  { test: /^share-download\.mp4$/, max: 8 * GB },
  { test: /^share-(360|720|1080|2160)\.mp4$/, max: 8 * GB },
  { test: /^engage-reply-[a-z0-9]{6,24}\.webm$/, max: 200 * MB },
]

/** The recording's own main picture: video.webm, a track file, or an exported MP4 the recording names as its video. */
const MAIN: Rule = { test: /^(video\.webm|track-[a-z0-9][a-z0-9-]{0,40}\.(webm|mp4)|[a-z0-9][a-z0-9._-]{0,80}\.mp4)$/, max: 8 * GB }

/** Files the relay itself makes in a recording's folder: never taken from an install, never removed by a publish. */
export const RELAY_OWN = /^(share-events\.jsonl|relay-manifest\.json|relay-tombstones\.json|engage-reply-[a-z0-9]{6,24}\.webm|engage\.json)$/

export interface Allowed {
  /** The cap in bytes. */
  max: number
  /** True for a name only the recording's own record of its main video may use (checked again at publish). */
  main: boolean
}

export function allowed(name: string): Allowed | undefined {
  const fixed = STATIC_RULES.find((r) => r.test.test(name))
  if (fixed) return { max: fixed.max, main: false }
  if (MAIN.test.test(name)) return { max: MAIN.max, main: true }
  return undefined
}

/** Names whose bytes are media: sealed at rest when the relay has a seal key. */
export function isMedia(name: string): boolean {
  return /\.(mp4|webm|gif|png|jpg|webp|wav)$/.test(name)
}

export const RECORDING_ID = /^[a-z0-9][a-z0-9-]{0,80}$/
export const SHA256 = /^[0-9a-f]{64}$/

/**
 * What the ai feature keeps. Per recording: <data>/recordings/<id>/ai.json, every output it made (a title suggestion, a
 * summary, chapters, tasks, call-to-action suggestions, documents by kind, messages by channel, the prompt for agents)
 * with the provider that made it, so a person can edit any of them and regenerate any one. Per feature: <data>/ai/
 * settings.json (provider, model, what to make after a recording is saved) and <data>/ai/key.json (the Anthropic key,
 * 0600, never sent back to the client).
 */
import { z } from 'zod'
import { ProvidersSchema } from './providers.js'

/** Every output the feature makes. Documents start with doc-, issues with issue-, messages with msg-. */
export const KINDS = [
  'title', 'summary', 'chapters', 'tasks', 'ctas', 'notes', 'jira-updates', 'speaker-notes', 'cuts', 'overlays', 'agent-prompt',
  'doc-sop', 'doc-guide', 'doc-pr', 'doc-qa', 'doc-code', 'doc-confluence',
  'issue-jira', 'issue-linear', 'issue-github',
  'msg-slack', 'msg-teams', 'msg-email', 'msg-jira',
] as const
export const KindSchema = z.enum(KINDS)
export type Kind = z.infer<typeof KindSchema>

/** Outputs whose lines are also kept as timed items (a task list, chapters, cuts...). */
export const ITEM_KINDS: readonly Kind[] = ['chapters', 'tasks', 'ctas', 'cuts', 'overlays']

export const ProviderIdSchema = z.enum(['anthropic', 'agent', 'local'])
export type ProviderId = z.infer<typeof ProviderIdSchema>

export const ToneSchema = z.enum(['neutral', 'friendly', 'formal', 'brief'])
export const TargetSchema = z.enum(['claude', 'cursor', 'codex'])
export type Tone = z.infer<typeof ToneSchema>
export type Target = z.infer<typeof TargetSchema>

export const ItemSchema = z.object({
  atMs: z.number().min(0).optional(),
  endMs: z.number().min(0).optional(),
  text: z.string().max(4000),
  url: z.string().max(2000).optional(),
  done: z.boolean().optional(),
  kind: z.string().max(40).optional(),
})
export type Item = z.infer<typeof ItemSchema>

export const OutputSchema = z.object({
  text: z.string().max(200_000),
  items: z.array(ItemSchema).max(500).optional(),
  /** Who wrote it: a provider, or the person (an edit). */
  provider: z.enum(['anthropic', 'agent', 'local', 'person']),
  model: z.string().max(120).optional(),
  at: z.string(),
  tone: ToneSchema.optional(),
  target: TargetSchema.optional(),
  /** Translations of this output, by BCP 47 language tag. */
  translations: z.record(z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/), z.string().max(200_000)).optional(),
})
export type Output = z.infer<typeof OutputSchema>

export const FrameSchema = z.object({ atMs: z.number().min(0), file: z.string().regex(/^ai-frame-\d{1,3}\.jpg$/), title: z.string().max(300) })
export type Frame = z.infer<typeof FrameSchema>

export const AiFileSchema = z.object({
  ai: z.literal(1),
  outputs: z.partialRecord(KindSchema, OutputSchema).default({}),
  /** Pictures taken at each step (ffmpeg, when present), used by step-by-step guides and the agent prompt. */
  frames: z.array(FrameSchema).max(200).default([]),
  /** A synthesised voice-over (a local text-to-speech engine, labelled as synthesised wherever it is shown). */
  voice: z.object({
    file: z.literal('ai-voice.wav'), engine: z.string().max(60), script: z.string().max(20_000), at: z.string(),
    /** The voice is also one of the recording's audio tracks (track-ai-voice.webm), so every player and export has it. */
    track: z.boolean().optional(),
  }).optional(),
  /**
   * The AI avatar (avatar.ts, Loom R2-45): its mouth follows the voice-over, estimated from the audio itself as one
   * viseme per 10 ms (`visemes`, avatar-visemes.ts encode) and, for older files, as mouth-open levels 0..3 at `fps`
   * (`levels`); made from the voice of `voiceAt` (a newer voice-over needs it made again). Drawn in the look chosen
   * in Settings, AI (a drawn one or the person's photo), always labelled "AI avatar", by the player, share pages and
   * embeds, and burnt into MP4 exports. `track` says the studio recorded the avatar as the camera track instead.
   */
  avatar: z.object({
    on: z.boolean(), fps: z.number().int().min(5).max(60), levels: z.string().regex(/^[0-3]*$/).max(60 * 60 * 60), voiceAt: z.string(), at: z.string(),
    visemes: z.string().regex(/^[0-9:;<=>?@A-L]*$/).max(60 * 60 * 100).optional(),
    look: z.enum(['classic', 'minimal', 'robot', 'photo']).optional(),
    seed: z.number().int().min(0).max(4294967295).optional(),
    /** The photo copied into the recording's folder for the photo look (ai-avatar-photo.<ext>), with its landmarks. */
    photo: z.object({ file: z.string().regex(/^ai-avatar-photo\.(jpg|png|webp)$/), landmarks: z.lazy(() => LandmarksSchema) }).optional(),
  }).optional(),
  /** The studio recorded the AI avatar as this recording's camera track (R1-05): the bubble is the avatar, labelled. */
  avatarTrack: z.boolean().optional(),
})
export type AiFile = z.infer<typeof AiFileSchema>

export function emptyAi(): AiFile {
  return { ai: 1, outputs: {}, frames: [] }
}

/**
 * Who makes the vectors for search inside recordings (provider.ts EmbeddingProvider): the built-in hashed vectors (no
 * model, the default), Ollama on localhost with the model named here (nomic-embed-text, all-minilm...), or an
 * OpenAI-compatible server (llama.cpp's llama-server, LM Studio) at a URL the person sets.
 */
export const EmbeddingSettingsSchema = z.object({
  provider: z.enum(['builtin', 'ollama', 'openai']).default('builtin'),
  model: z.string().min(1).max(120).regex(/^[a-zA-Z0-9._:/-]+$/).optional(),
  url: z.string().max(300).refine((u) => /^https?:\/\/[^\s]+$/.test(u), 'must be an http(s) URL').optional(),
})
export type EmbeddingSettings = z.infer<typeof EmbeddingSettingsSchema>

/** Where the eyes and the mouth are on the avatar's photo, 0 to 1 of the picture (the mesh puppet is driven from them). */
const Point = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
export const LandmarksSchema = z.object({ eyeL: Point, eyeR: Point, mouth: Point.extend({ w: z.number().min(0.05).max(0.6) }) })

export const SettingsSchema = z.object({
  provider: ProviderIdSchema.default('local'),
  embeddings: EmbeddingSettingsSchema.prefault({}),
  model: z.string().min(1).max(160).regex(/^[a-zA-Z0-9._:/@-]+$/).default('claude-sonnet-5-5'),
  /** The language model providers (providers.ts, CONTRACTS.md C2); absent in settings written before 0.15.0. */
  providers: ProvidersSchema.optional(),
  /** The Ask tab answers with the chosen language model only when this is on; off by default. */
  assistant: z.object({ enabled: z.boolean().default(false) }).default({ enabled: false }),
  /** Made automatically after a recording is saved (with the local provider or the Anthropic API; never the agent). */
  auto: z.array(KindSchema).max(KINDS.length).default(['title', 'summary', 'chapters', 'tasks', 'ctas']),
  /**
   * Who speaks a voice-over: the local engine (flite, espeak-ng, say), or the person's own text-to-speech service:
   * an OpenAI-compatible /v1/audio/speech endpoint (OpenAI, or any server that speaks that API) or ElevenLabs. The
   * service's key is kept apart (tts-key.json, 0600) and never sent back.
   */
  tts: z.object({
    engine: z.enum(['local', 'openai', 'elevenlabs']).default('local'),
    /** The service's base URL (https://api.openai.com, https://api.elevenlabs.io, or the person's own server). */
    url: z.string().url().max(300).regex(/^https?:\/\//).optional(),
    /** OpenAI-compatible: the model (tts-1, gpt-4o-mini-tts...). ElevenLabs: model_id. */
    model: z.string().min(1).max(120).regex(/^[a-zA-Z0-9._:/-]+$/).optional(),
    /** OpenAI-compatible: the voice name. ElevenLabs: the voice_id. */
    voice: z.string().min(1).max(120).regex(/^[a-zA-Z0-9._:/-]+$/).optional(),
    speed: z.number().min(0.25).max(4).optional(),
  }).default({ engine: 'local' }),
  /** How the avatar looks: one of the drawn looks, or the person's photo (kept in <data>/ai/avatar-photo.<ext>) with where its eyes and mouth are. */
  avatar: z.object({
    look: z.enum(['classic', 'minimal', 'robot', 'photo']).default('classic'),
    photo: z.object({ file: z.string().regex(/^avatar-photo\.(jpg|png|webp)$/), landmarks: LandmarksSchema }).optional(),
  }).default({ look: 'classic' }),
})
export type Settings = z.infer<typeof SettingsSchema>

export const KeyFileSchema = z.object({ key: z.string().min(10).max(400) })

/** The files the media route may serve from a recording folder: frames, the voice-over and the avatar's photo. */
export const AI_FILES = /^ai-(frame-\d{1,3}\.jpg|voice\.wav|avatar-photo\.(jpg|png|webp))$/

/** Labels people see, by kind. */
export const LABELS: Record<Kind, string> = {
  title: 'Title', summary: 'Summary', chapters: 'Chapters', tasks: 'Tasks', ctas: 'Links to offer', notes: 'Meeting notes and recap',
  'jira-updates': 'Jira work updates', 'speaker-notes': 'Speaker notes', cuts: 'Suggested cuts', overlays: 'Overlays',
  'agent-prompt': 'Prompt for agent',
  'doc-sop': 'SOP', 'doc-guide': 'Step-by-step guide', 'doc-pr': 'PR description', 'doc-qa': 'QA steps', 'doc-code': 'Code docs',
  'doc-confluence': 'Confluence page', 'issue-jira': 'Jira bug report', 'issue-linear': 'Linear issue', 'issue-github': 'GitHub issue',
  'msg-slack': 'Slack', 'msg-teams': 'Teams', 'msg-email': 'Email', 'msg-jira': 'Jira comment',
}

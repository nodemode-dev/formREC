/**
 * The ai feature's work, shared by its routes and its MCP tools: settings and the key, making outputs with the chosen
 * provider, edits, frames, the voice-over, translations, applying a title or summary to the recording, and search and
 * chat over the whole library with citations to timestamps.
 */
import { copyFile, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite, type Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { featureDir, readFeatureJson, readSidecar, writeFeatureJson, writeSidecar } from '../store.js'
import { AI_FILES, AiFileSchema, ITEM_KINDS, KeyFileSchema, SettingsSchema, emptyAi, type AiFile, type Item, type Kind, type Output, type ProviderId, type Settings, type Target, type Tone } from './schema.js'
import { seedOf } from '../../../shared/avatar-motion.js'
import { DEFAULT_LANDMARKS } from '../../../shared/avatar-draw.js'
import { speak, type TtsConfig } from './tts.js'
import { normalisePhoto, photoExt } from './avatar-photo.js'
import { avatarView } from './avatar-view.js'
import { voiceTrack } from './voice-track.js'
import { clock, gather, materialText, parseClock, type Material } from './material.js'
import { makeLocal, sentences, steps } from './heuristic.js'
import { SemanticIndex, momentLink, type IndexStatus, type Moment, type SearchFilters, type SearchResult } from './semantic.js'
import { embedderFor } from './embed.js'
import { words } from './text.js'
import { AgentPending, ProviderError, SYSTEM, agentProvider, anthropicProvider, instruction, localProvider, type Fetch, type Provider } from './provider.js'
import { addressAllowed, keyRef, listModels, modelProvider, needsKey, normalised, type ModelInfo, type Providers } from './providers.js'
import { Store } from '../../store/form-secrets.js'
import { extractFrames, sceneChanges, synthesise } from './media.js'
import { sceneChapters, type SceneChapters } from './scenes.js'
import { readBugReport } from '../extension/bugreport.js'
import { allowedRoots } from '../../anchors/codebase.js'
import { mapBugReport } from './bugcode.js'
import type { BugCode, BugReport } from './bugreport.js'
import { figmaZip } from './figma.js'
import { AVATAR_FPS, mouthLevels, visemesFromWav } from './avatar.js'
import { addOverlayItems, jiraBody, jiraUpdates, overlayItems, type JiraUpdate } from './apply.js'

export const FEATURE_ID = 'ai'

export class AiError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

export interface EngineDeps {
  library: Library
  dataDir: string
  fetcher?: Fetch
  /** The player link for a recording on the running server, when one is running. */
  player?(id: string): Promise<string | undefined>
  now?(): Date
  /** The codebases a bug report's stack frames may be mapped into (default: allowedRoots, src/anchors/codebase.ts). */
  roots?(): readonly string[]
}

export interface PublicSettings extends Settings {
  hasKey: boolean; hasTtsKey: boolean
  providers: Providers; assistant: { enabled: boolean }
  /** Which providers have a key kept (its last four characters at most, never the key), and where keys are kept. */
  keys: Record<string, boolean>; keyEnds: Record<string, string>; ttsKeyEnd: string; keyStore: string
}

export interface GenerateOptions { tone?: Tone; target?: Target; provider?: ProviderId }

export type Hit = Moment
/** A moment an answer rests on: `label` is "Title, m:ss" and `link` opens the player at that time (formrec://f/<id>?t=<s>). */
export interface Citation { n: number; recordingId: string; title: string; atMs: number; endMs: number; text: string; kind: Moment['kind']; speaker?: string; time: string; label: string; link: string }
export interface Answer {
  answer: string
  /** The answer with every [n] written as a Markdown link "[Title, m:ss](formrec://f/<id>?t=<s>)". */
  markdown: string
  citations: Citation[]
  provider: ProviderId
  model?: string
  mode: SearchResult['mode']
  warning?: string
}

export class AiEngine {
  private index: SemanticIndex | undefined
  private store: Store | undefined
  private sealed: Promise<void> | undefined

  constructor(private readonly deps: EngineDeps) {}

  /** The search index (semantic.ts): chunks and vectors under <data>/ai/index/, built in the background. */
  semantic(): SemanticIndex {
    this.index ??= new SemanticIndex({
      library: this.deps.library, dataDir: this.deps.dataDir, fetcher: this.deps.fetcher, now: this.deps.now,
      embeddings: async () => (await this.settings()).embeddings,
    })
    return this.index
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString()
  }

  /** The key store for this data folder (src/store/form-secrets.ts): the keychain first, else the sealed file. */
  private secrets(): Store {
    this.store ??= new Store('formrec', this.deps.dataDir)
    return this.store
  }

  /** The plain key files kept before 0.15.0 are sealed once and removed only after sealing succeeded. */
  private legacy(): Promise<void> {
    this.sealed ??= (async () => {
      for (const [file, name] of [['key', keyRef('anthropic')], ['tts-key', 'tts']] as const) {
        try {
          const old = await readFeatureJson(this.deps.dataDir, FEATURE_ID, file, KeyFileSchema)
          if (!old?.key) continue
          this.secrets().migratePlain(name, old.key)
        } catch (error) {
          this.sealed = undefined
          throw new AiError((error as Error).message, 500)
        }
        await rm(path.join(await featureDir(this.deps.dataDir, FEATURE_ID), `${file}.json`), { force: true })
      }
    })()
    return this.sealed
  }

  private async secret(name: string): Promise<string | undefined> {
    await this.legacy()
    try {
      return this.secrets().get(name)
    } catch (error) {
      throw new AiError((error as Error).message, 500)
    }
  }

  private async storeSecret(name: string, value: string | null | undefined): Promise<void> {
    if (value === undefined) return
    await this.legacy()
    try {
      if (value === null) this.secrets().delete(name)
      else this.secrets().set(name, value.trim())
    } catch (error) {
      throw new AiError((error as Error).message, 500)
    }
  }

  async settings(): Promise<PublicSettings> {
    const s = (await readFeatureJson(this.deps.dataDir, FEATURE_ID, 'settings', SettingsSchema)) ?? SettingsSchema.parse({})
    const providers = normalised(s.providers, s.model)
    const active = providers.list.find((e) => e.id === providers.active)!
    const keys: Record<string, boolean> = {}
    const keyEnds: Record<string, string> = {}
    for (const e of providers.list) {
      const { saved, last4 } = await this.known(keyRef(e.id))
      keys[e.id] = saved
      if (last4) keyEnds[e.id] = last4
    }
    const tts = await this.known('tts')
    const assistant = s.providers ? s.assistant : { enabled: s.provider === 'anthropic' && keys['anthropic'] === true }
    return {
      ...s, model: active.model || s.model, providers, assistant, keys, keyEnds, keyStore: this.secrets().where().backend,
      hasKey: keys[active.id] === true || !needsKey(active), hasTtsKey: tts.saved, ttsKeyEnd: tts.last4,
    }
  }

  private async known(name: string): Promise<{ saved: boolean; last4: string }> {
    await this.legacy()
    try {
      return this.secrets().known(name)
    } catch (error) {
      throw new AiError((error as Error).message, 500)
    }
  }

  private async key(): Promise<string | undefined> {
    const s = await this.settings()
    return this.secret(keyRef(s.providers.active))
  }

  private async ttsKey(): Promise<string | undefined> {
    return this.secret('tts')
  }

  /** The active provider's models, from its GET /models (CONTRACTS.md C2). */
  async models(id?: string): Promise<ModelInfo[]> {
    const s = await this.settings()
    const entry = s.providers.list.find((e) => e.id === (id ?? s.providers.active))
    if (!entry) throw new AiError(`There is no provider ${id ?? ''}.`, 404)
    return listModels(entry, await this.secret(keyRef(entry.id)), this.deps.fetcher)
  }

  /**
   * key, ttsKey: a new key, null to forget it, undefined to keep it; key belongs to the active provider, or to
   * providerKey's id. Keys are never returned.
   */
  async setSettings(patch: Partial<Settings> & { key?: string | null; ttsKey?: string | null; providerKey?: { id: string; key: string | null } }): Promise<PublicSettings> {
    const { key, ttsKey, providerKey, ...rest } = patch
    const current = await this.settings()
    const given = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined))
    // A look change keeps the photo that was kept; a voice change keeps nothing but what it names.
    const avatar = given['avatar'] ? { ...current.avatar, ...(given['avatar'] as Settings['avatar']) } : current.avatar
    let providers = normalised((given['providers'] as Settings['providers']) ?? current.providers)
    if (given['model'] !== undefined && given['providers'] === undefined) providers = { ...providers, list: providers.list.map((e) => (e.id === providers.active ? { ...e, model: given['model'] as string } : e)) }
    if (providers.list.some((e) => e.base_url && !addressAllowed(e))) throw new AiError('A preset keeps its own address; only Ollama, LM Studio and your own providers take another.', 400)
    const model = providers.list.find((e) => e.id === providers.active)?.model || (given['model'] as string | undefined) || current.model
    const next = SettingsSchema.parse({ provider: current.provider, auto: current.auto, embeddings: current.embeddings, tts: current.tts, assistant: current.assistant, ...given, model, providers, avatar })
    try {
      embedderFor(next.embeddings)
    } catch (error) {
      throw new AiError((error as Error).message, 400)
    }
    if (next.avatar.look === 'photo' && !next.avatar.photo) throw new AiError('Add your photo first (Settings, AI, Avatar), then choose the photo look.', 409)
    await writeFeatureJson(this.deps.dataDir, FEATURE_ID, 'settings', SettingsSchema, next)
    await this.storeSecret(keyRef(providers.active), key)
    if (providerKey && providers.list.some((e) => e.id === providerKey.id)) await this.storeSecret(keyRef(providerKey.id), providerKey.key)
    await this.storeSecret('tts', ttsKey)
    for (const gone of current.providers.list.filter((e) => !providers.list.some((n) => n.id === e.id))) await this.storeSecret(keyRef(gone.id), null)
    return this.settings()
  }

  /** The person's photo for the photo avatar: normalised to a square (FFmpeg when present), kept private in <data>/ai/. */
  async setPhoto(bytes: Buffer, landmarks = DEFAULT_LANDMARKS): Promise<PublicSettings> {
    const ext = photoExt(bytes)
    if (!ext) throw new AiError('The photo must be a PNG, JPEG or WebP picture.', 415)
    const dir = await featureDir(this.deps.dataDir, FEATURE_ID)
    const made = await normalisePhoto(bytes, ext)
    for (const old of ['jpg', 'png', 'webp']) await rm(path.join(dir, `avatar-photo.${old}`), { force: true })
    const file = `avatar-photo.${made.ext}`
    await atomicWrite(path.join(dir, file), made.bytes)
    return this.setSettings({ avatar: { look: 'photo', photo: { file, landmarks } } })
  }

  /** Move the eyes and mouth markers of the kept photo. */
  async setLandmarks(landmarks: NonNullable<Settings['avatar']['photo']>['landmarks']): Promise<PublicSettings> {
    const current = await this.settings()
    if (!current.avatar.photo) throw new AiError('There is no photo yet.', 404)
    return this.setSettings({ avatar: { ...current.avatar, photo: { ...current.avatar.photo, landmarks } } })
  }

  /** The kept photo's file, for the settings preview. */
  async photoFile(): Promise<{ file: string; type: string } | undefined> {
    const photo = (await this.settings()).avatar.photo
    if (!photo) return undefined
    return { file: path.join(await featureDir(this.deps.dataDir, FEATURE_ID), photo.file), type: photo.file.endsWith('.png') ? 'image/png' : photo.file.endsWith('.webp') ? 'image/webp' : 'image/jpeg' }
  }

  /** The person's TTS service as the speaker needs it, or undefined for the local engine. */
  private async ttsConfig(): Promise<TtsConfig | undefined> {
    const { tts } = await this.settings()
    if (tts.engine === 'local') return undefined
    return { engine: tts.engine, url: tts.url, model: tts.model, voice: tts.voice, speed: tts.speed, key: await this.ttsKey() }
  }

  async provider(id?: ProviderId): Promise<Provider> {
    const s = await this.settings()
    const which = id ?? s.provider
    if (which === 'agent') return agentProvider()
    if (which === 'local') return localProvider()
    const entry = s.providers.list.find((e) => e.id === s.providers.active)!
    const key = await this.key()
    if (entry.id === 'anthropic') {
      if (!key) throw new AiError('The Anthropic provider needs a key: add one in Settings, AI.', 400)
      return anthropicProvider(key, s.model, this.deps.fetcher)
    }
    try {
      return modelProvider(entry, key, this.deps.fetcher)
    } catch (error) {
      throw new AiError((error as Error).message, 400)
    }
  }

  private async recording(id: string): Promise<Recording> {
    const rec = await this.deps.library.get(id)
    if (!rec) throw new AiError(`no recording ${id}`, 404)
    return rec
  }

  async read(id: string): Promise<AiFile> {
    await this.recording(id)
    return (await readSidecar(this.deps.library, id, FEATURE_ID, AiFileSchema)) ?? emptyAi()
  }

  private async write(id: string, file: AiFile): Promise<AiFile> {
    return writeSidecar(this.deps.library, id, FEATURE_ID, AiFileSchema, file)
  }

  async material(id: string): Promise<Material> {
    const rec = await this.recording(id)
    const file = await this.read(id)
    const m = await gather(this.deps.library, rec, file.frames, await this.deps.player?.(id))
    // Bug report mode: the console, failed requests and device the extension kept with this take, when it did.
    const bug = await readBugReport(this.deps.library, id)
    if (!bug) return m
    return { ...m, bug, ...(await this.bugCode(bug, rec).then((bugCode) => (bugCode ? { bugCode } : {}))) }
  }

  /** The report's stack frames and failing step mapped into the operator's codebase; undefined when there is none. */
  private async bugCode(bug: BugReport, rec: Recording): Promise<BugCode | undefined> {
    try {
      return await mapBugReport(bug, rec, this.deps.roots?.() ?? allowedRoots([]))
    } catch {
      return undefined
    }
  }

  private mainVideo(rec: Recording): string | undefined {
    if (!rec.video) return undefined
    if (rec.video === 'video.webm') return this.deps.library.file(rec.id, 'video.webm')
    const track = rec.tracks.find((t) => t.file === rec.video)
    return track ? path.join(this.deps.library.folder(rec.id), track.file) : undefined
  }

  /** Chapter suggestions from screen changes merged with the recording's own chapters and speech (scenes.ts); nothing is saved. */
  async sceneChapters(id: string): Promise<SceneChapters> {
    const rec = await this.recording(id)
    return sceneChapters({ library: this.deps.library, rec, material: await this.material(id), video: this.mainVideo(rec) })
  }

  private async scenes(rec: Recording): Promise<number[]> {
    const video = this.mainVideo(rec)
    if (!video || rec.chapters.length > 0) return []
    try {
      await stat(video)
    } catch {
      return []
    }
    return sceneChanges(video)
  }

  /** Make outputs with a provider and save them. The agent provider cannot be called: it raises AgentPending. */
  async generate(id: string, kinds: readonly Kind[], opts: GenerateOptions = {}): Promise<AiFile> {
    const rec = await this.recording(id)
    const provider = await this.provider(opts.provider)
    if (provider.id === 'agent') throw new AgentPending()
    const m = await this.material(id)
    const scenes = kinds.includes('chapters') && provider.id === 'local' ? await this.scenes(rec) : []
    const made: Partial<Record<Kind, Output>> = {}
    const text = materialText(m)
    for (const kind of kinds) {
      const at = this.now()
      const local = (): Output => ({ ...makeLocal(kind, m, { tone: opts.tone, target: opts.target, scenes }), provider: 'local', at, tone: opts.tone, target: opts.target })
      // Calls to action come from the URLs themselves: no model adds anything a list of links does not have.
      if (provider.id === 'local' || kind === 'ctas') {
        made[kind] = local()
        continue
      }
      const out = await provider.complete([{ role: 'user', content: `${instruction(kind, opts)}\n\n<material>\n${text}\n</material>` }], { system: SYSTEM, maxTokens: kind.startsWith('doc-') || kind === 'agent-prompt' || kind === 'notes' ? 4096 : 1024 })
      made[kind] = { text: out, items: ITEM_KINDS.includes(kind) ? parseItems(kind, out) : undefined, provider: 'anthropic', model: provider.model, at, tone: opts.tone, target: opts.target }
    }
    const file = await this.read(id)
    return this.write(id, { ...file, outputs: { ...file.outputs, ...keepDone(file.outputs, made) } })
  }

  /** Save an output someone wrote: the person (an edit) or their agent. Items are parsed from the text when not given. */
  async set(id: string, kind: Kind, input: { text: string; items?: Item[]; provider: 'agent' | 'person'; tone?: Tone; target?: Target }): Promise<AiFile> {
    const file = await this.read(id)
    const items = input.items ?? (ITEM_KINDS.includes(kind) ? parseItems(kind, input.text) : undefined)
    const prev = file.outputs[kind]
    const output: Output = { text: input.text, items, provider: input.provider, at: this.now(), tone: input.tone ?? prev?.tone, target: input.target ?? prev?.target }
    return this.write(id, { ...file, outputs: { ...file.outputs, [kind]: output } })
  }

  /** Check off a task (or un-check it), by its index in the tasks output. */
  async task(id: string, index: number, done: boolean): Promise<AiFile> {
    const file = await this.read(id)
    const tasks = file.outputs.tasks
    const item = tasks?.items?.[index]
    if (!tasks || !item) throw new AiError(`no task ${index}`, 404)
    const items = tasks.items!.map((t, i) => (i === index ? { ...t, done } : t))
    return this.write(id, { ...file, outputs: { ...file.outputs, tasks: { ...tasks, items } } })
  }

  /** A picture at each step (chapters, or the steps found in the transcript), for guides and the agent prompt. */
  async frames(id: string): Promise<AiFile> {
    const rec = await this.recording(id)
    const video = this.mainVideo(rec)
    if (!video) throw new AiError('This recording has no picture to take frames from.', 400)
    const m = await this.material(id)
    const list = steps({ ...m, frames: [] }, await this.scenes(rec))
    const times = list.length > 0 ? list.map((s) => s.atMs) : [0]
    const files = await extractFrames(video, this.deps.library.folder(id), times)
    const frames = files.flatMap((file, i) => (file ? [{ atMs: times[i]!, file, title: list[i]?.title ?? rec.title }] : []))
    const file = await this.read(id)
    return this.write(id, { ...file, frames })
  }

  async voice(id: string, script?: string): Promise<AiFile> {
    const m = await this.material(id)
    const text = (script ?? m.segments.map((s) => s.text).join(' ')).trim()
    if (!text) throw new AiError('A voice-over needs a script: nothing was said in this recording.', 400)
    if (text.length > 20_000) throw new AiError('The script is longer than 20000 characters.', 400)
    const wavFile = path.join(this.deps.library.folder(id), 'ai-voice.wav')
    // The person's own TTS service when Settings, AI, Voice names one; otherwise the engine on this computer.
    const cfg = await this.ttsConfig()
    let engine: string
    if (cfg) {
      await atomicWrite(wavFile, await speak(cfg, text, this.deps.fetcher))
      engine = cfg.engine
    } else {
      engine = await synthesise(text, wavFile, this.deps.dataDir)
    }
    // Also an audio track of the recording (when it has tracks and FFmpeg can make it), so every player and export has it.
    const rec = await this.recording(id)
    const track = await voiceTrack(this.deps.library, rec, wavFile).catch(() => false)
    const file = await this.read(id)
    const saved = await this.write(id, { ...file, voice: { file: 'ai-voice.wav', engine, script: text, at: this.now(), ...(track ? { track: true } : {}) } })
    // A new voice-over: the avatar's mouth follows the new one (or turns off when it cannot be read).
    if (saved.avatar?.on) return this.avatar(id, true).catch(() => this.avatar(id, false))
    return saved
  }

  /**
   * Turn the AI avatar on (its lip sync estimated from the current voice-over's audio, avatar.ts, in the look chosen
   * in Settings, AI) or off. The photo look copies the person's photo into the recording's folder, so share pages and
   * exports have it wherever the recording goes.
   */
  async avatar(id: string, on: boolean): Promise<AiFile> {
    const file = await this.read(id)
    if (!on) return this.write(id, file.avatar ? { ...file, avatar: { ...file.avatar, on: false } } : file)
    if (!file.voice) throw new AiError('The avatar speaks the voice-over: synthesise a voice-over first (AI panel, Voice-over).', 404)
    let levels: string
    let visemes: string
    try {
      const wav = await readFile(path.join(this.deps.library.folder(id), file.voice.file))
      levels = mouthLevels(wav)
      visemes = visemesFromWav(wav)
    } catch (error) {
      throw new AiError(`The voice-over could not be read for the avatar: ${(error as Error).message}`, 422)
    }
    const { avatar: chosen } = await this.settings()
    let photo: NonNullable<AiFile['avatar']>['photo']
    if (chosen.look === 'photo' && chosen.photo) {
      const ext = chosen.photo.file.split('.').pop()!
      const name = `ai-avatar-photo.${ext}`
      const dir = this.deps.library.folder(id)
      for (const old of ['jpg', 'png', 'webp']) if (old !== ext) await rm(path.join(dir, `ai-avatar-photo.${old}`), { force: true })
      const tmp = path.join(dir, `${name}.tmp`)
      await copyFile(path.join(await featureDir(this.deps.dataDir, FEATURE_ID), chosen.photo.file), tmp)
      await rename(tmp, path.join(dir, name))
      photo = { file: name, landmarks: chosen.photo.landmarks }
    }
    const look = chosen.look === 'photo' && !photo ? 'classic' : chosen.look
    return this.write(id, {
      ...file,
      avatar: { on: true, fps: AVATAR_FPS, levels, visemes, look, seed: seedOf(id), voiceAt: file.voice.at, at: this.now(), ...(photo ? { photo } : {}) },
    })
  }

  /** What a page needs to draw the avatar of a recording (undefined when it is off). */
  async avatarView(id: string): Promise<Awaited<ReturnType<typeof avatarView>>> {
    return avatarView(this.deps.library, await this.recording(id), await this.read(id))
  }

  /** The studio recorded the avatar as the camera track (R1-05): note it, so surfaces know the bubble is an avatar. */
  async avatarTrack(id: string, on: boolean): Promise<AiFile> {
    const file = await this.read(id)
    return this.write(id, { ...file, avatarTrack: on })
  }

  async translate(id: string, kind: Kind, to: string): Promise<AiFile> {
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(to)) throw new AiError(`not a language tag: ${to}`)
    const file = await this.read(id)
    const output = file.outputs[kind]
    if (!output) throw new AiError(`Make the ${kind} first, then translate it.`, 404)
    const provider = await this.provider()
    const [text] = await provider.translate([output.text], to)
    const next = { ...output, translations: { ...(output.translations ?? {}), [to]: text ?? output.text } }
    return this.write(id, { ...file, outputs: { ...file.outputs, [kind]: next } })
  }

  /** Use the title or summary output as the recording's own (a new version of recording.json, built as a new value). */
  async apply(id: string, kind: 'title' | 'summary'): Promise<Recording> {
    const rec = await this.recording(id)
    const text = (await this.read(id)).outputs[kind]?.text.trim()
    if (!text) throw new AiError(`Make the ${kind} first.`, 404)
    return this.deps.library.save({ ...rec, [kind]: kind === 'title' ? text.slice(0, 200) : text.slice(0, 4000) })
  }

  /** Frames for Figma: a zip of a PNG at each step and README.txt (figma.ts says what Figma can and cannot do with them). */
  async figma(id: string): Promise<{ zip: Buffer; frames: number; name: string }> {
    const rec = await this.recording(id)
    const video = this.mainVideo(rec)
    if (!video) throw new AiError('This recording has no picture to take frames from.', 400)
    const m = await this.material(id)
    const list = steps({ ...m, frames: [] }, await this.scenes(rec))
    const chosen = list.length > 0 ? list.map((s) => ({ atMs: s.atMs, title: s.title })) : [{ atMs: 0, title: rec.title }]
    const { subjectOf } = await import('../integrations/subject.js')
    const player = await this.deps.player?.(id)
    const link = (await subjectOf(this.deps.library, rec, { playerBase: player ? `${new URL(player).origin}/` : undefined }).catch(() => undefined))?.link ?? player ?? `#/f/${id}`
    const made = await figmaZip(video, rec.title, link, chosen)
    return { ...made, name: `${rec.id}-figma-frames.zip` }
  }

  /** Put the suggested overlays on the recording's annotate track (apply.ts). Applying again replaces them. */
  async applyOverlays(id: string): Promise<{ added: number; ids: string[] }> {
    const rec = await this.recording(id)
    const items = overlayItems(await this.read(id), rec.durationMs)
    if (items.length === 0) throw new AiError('Make the overlays first: there are no suggested overlay items to add.', 404)
    return addOverlayItems(this.deps.library, id, items, this.deps.now?.() ?? new Date())
  }

  /**
   * Create Jira work items from the jira-updates output, through the integrations feature (apply.ts). `which` picks
   * updates by their index in jiraUpdates (all when left out). Each result says what Jira answered, or why it failed.
   */
  async applyJira(id: string, which?: number[]): Promise<{ created: { title: string; id?: string; url?: string; error?: string }[] }> {
    const rec = await this.recording(id)
    const updates = jiraUpdates(await this.read(id))
    if (updates.length === 0) throw new AiError('Make the Jira updates first: there are no suggested updates to create.', 404)
    const chosen = which ? which.map((n) => updates[n]).filter((u): u is JiraUpdate => Boolean(u)) : updates
    const { readConnections, service } = await import('../integrations/connections.js')
    const { sendTo } = await import('../integrations/index.js')
    const { subjectOf } = await import('../integrations/subject.js')
    const c = await readConnections(this.deps.dataDir)
    if (!service(c, 'jira')) throw new AiError('Jira is not connected: add the site, email, API token and project in Settings, Integrations.', 400)
    const player = await this.deps.player?.(id)
    const playerBase = player ? `${new URL(player).origin}/` : undefined
    const s = await subjectOf(this.deps.library, rec, { publicBase: c.publicBase, playerBase })
    const bug = await readBugReport(this.deps.library, id)
    const code = bug ? await this.bugCode(bug, rec) : undefined
    const created: { title: string; id?: string; url?: string; error?: string }[] = []
    for (const u of chosen) {
      try {
        const made = await sendTo(this.deps.library, c, 'jira', { ...s, ai: { ...s.ai, bugReport: jiraBody(rec, u, s.link, bug, code) } }, { title: u.title })
        created.push({ title: u.title, id: (made as { id?: string }).id, url: (made as { url?: string }).url })
      } catch (error) {
        created.push({ title: u.title, error: (error as Error).message })
      }
    }
    return { created }
  }

  /** After a recording is saved: the outputs Settings asks for, made once, when the recording has none yet. */
  async auto(rec: Recording): Promise<void> {
    const s = await this.settings()
    if (s.auto.length === 0 || s.provider === 'agent') return
    const existing = await readSidecar(this.deps.library, rec.id, FEATURE_ID, AiFileSchema).catch(() => undefined)
    if (existing) return
    await this.generate(rec.id, s.auto, { provider: s.provider === 'anthropic' && !s.hasKey ? 'local' : s.provider })
  }

  /**
   * Search inside recordings (semantic.ts): hybrid keyword and meaning search over the index of transcript windows,
   * titles, chapters, comments and documents, with the moment (start and end in ms, speaker) of each hit.
   */
  async searchMoments(query: string, limit = 12, filters: SearchFilters = {}): Promise<SearchResult> {
    if (filters.id) await this.recording(filters.id)
    return this.semantic().search(query.trim(), limit, filters)
  }

  /** The ranked moments only (the shape the first version of this method answered). */
  async search(query: string, limit = 12, only?: string, filters: SearchFilters = {}): Promise<Hit[]> {
    return (await this.searchMoments(query, limit, { ...filters, ...(only ? { id: only } : {}) })).hits
  }

  async indexStatus(): Promise<IndexStatus> {
    return this.semantic().status()
  }

  /** Bring the index up to date now; `rebuild` makes every vector again (for example after a model was replaced in place). */
  async reindex(rebuild = false): Promise<IndexStatus> {
    const index = this.semantic()
    if (rebuild) for (const rec of await this.deps.library.list()) index.enqueue(rec.id, true)
    await index.sync(120_000)
    return index.status()
  }

  /** Ask your recordings: an answer with numbered citations to moments. Local: the best moments, quoted. */
  /** window: asked from the window's Ask tab, which uses the language model only with Settings, AI, Assistant on. */
  async ask(question: string, only?: string, filters: SearchFilters = {}, window = false): Promise<Answer> {
    const found = await this.searchMoments(question, 8, { ...filters, ...(only ? { id: only } : {}) })
    const citations: Citation[] = found.hits.map((h, i) => ({
      n: i + 1, recordingId: h.recordingId, title: h.title, atMs: h.atMs, endMs: h.endMs, text: h.text, kind: h.kind,
      ...(h.speaker ? { speaker: h.speaker } : {}), time: h.time, label: `${h.title}, ${h.time}`, link: momentLink(h.recordingId, h.atMs),
    }))
    const s = await this.settings()
    const which: ProviderId = s.provider === 'anthropic' && s.hasKey && (!window || s.assistant.enabled) ? 'anthropic' : 'local'
    const extra = { mode: found.mode, ...(found.warning ? { warning: found.warning } : {}) }
    if (citations.length === 0) {
      const none = 'Nothing in your recordings matches that question.'
      return { answer: none, markdown: none, citations, provider: which, ...extra }
    }
    if (which === 'local') {
      const top = citations.slice(0, 3)
      const answer = [`The closest moments in your recordings:`, ...top.map((c) => `[${c.n}] ${c.title} at ${c.time}: "${c.text.length > 200 ? `${c.text.slice(0, 200)}...` : c.text}"`)].join('\n')
      return { answer, markdown: linkCitations(answer, citations), citations, provider: 'local', ...extra }
    }
    const provider = await this.provider('anthropic')
    const context = citations.map((c) => `[${c.n}] ${c.title} at ${c.time}${c.speaker ? ` (${c.speaker})` : ''}: ${c.text}`).join('\n')
    const answer = await provider.complete([{ role: 'user', content: `Answer the question from these moments of the person's recordings only. Cite moments as [n]. If they do not answer it, say so.\n\n<moments>\n${context}\n</moments>\n\nQuestion: ${question}` }], { system: SYSTEM, maxTokens: 1024 })
    return { answer, markdown: linkCitations(answer, citations), citations, provider: 'anthropic', model: provider.model, ...extra }
  }

  /** The files of a recording this feature may serve (checked against AI_FILES). */
  static servable(name: string): boolean {
    return AI_FILES.test(name)
  }
}

export { words }

/** Every [n] in an answer that names a citation becomes the link "[Title, m:ss](formrec://f/<id>?t=<s>)". */
export function linkCitations(answer: string, citations: readonly Citation[]): string {
  return answer.replace(/\[(\d{1,2})\]/g, (whole, n: string) => {
    const c = citations[Number(n) - 1]
    return c ? `[${c.label.replace(/[[\]]/g, '')}](${c.link})` : whole
  })
}

/** Lines like "1:02 text" or "1:02-1:10 text" (and "- text" for tasks) as items. */
export function parseItems(kind: Kind, text: string): Item[] {
  const out: Item[] = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim()
    if (!line) continue
    const m = /^\[?(\d{1,2}(?::\d{2}){1,2})\]?(?:\s*-\s*\[?(\d{1,2}(?::\d{2}){1,2})\]?)?\s+(.*)$/.exec(line)
    const atMs = m ? parseClock(m[1]!) : undefined
    const endMs = m?.[2] ? parseClock(m[2]) : undefined
    let rest = (m ? m[3]! : line).trim()
    const item: Item = { text: rest }
    if (atMs !== undefined) item.atMs = atMs
    if (endMs !== undefined) item.endMs = endMs
    if (kind === 'overlays') {
      const k = /^\[(intro|point|outro)\]\s*(.*)$/.exec(rest)
      if (k) { item.kind = k[1]; rest = k[2]!; item.text = rest }
    }
    if (kind === 'ctas') {
      const url = /(https?:\/\/\S+)$/.exec(rest)?.[1]
      if (url) { item.url = url; item.text = rest.slice(0, -url.length).trim() || url }
    }
    if (kind === 'tasks') item.done = false
    if (kind !== 'tasks' && atMs === undefined && kind !== 'ctas') continue
    out.push(item)
  }
  return out.slice(0, 500)
}

/** A regenerated task list keeps the check marks of tasks with the same text. */
function keepDone(prev: AiFile['outputs'], made: Partial<Record<Kind, Output>>): Partial<Record<Kind, Output>> {
  const tasks = made.tasks
  const old = prev.tasks?.items
  if (!tasks?.items || !old) return made
  const done = new Set(old.filter((t) => t.done).map((t) => t.text))
  return { ...made, tasks: { ...tasks, items: tasks.items.map((t) => (done.has(t.text) ? { ...t, done: true } : t)) } }
}

export { ProviderError, AgentPending }

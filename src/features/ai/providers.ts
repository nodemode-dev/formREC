/**
 * The language model providers (CONTRACTS.md C2): the nine presets and the person's own, stored as `providers` in
 * <data>/ai/settings.json, keys in the key store (src/store/form-secrets.ts) under `provider:<id>`. OpenCode picks the
 * wire per model: ids starting gpt- use /responses, ids its model list marks Anthropic-compatible use /messages, the
 * rest /chat/completions; Anthropic uses the Messages API; every other preset chat completions. A key goes only to
 * the provider's own address, and only over https or to this computer.
 */
import { z } from 'zod'
import { ANTHROPIC_VERSION, ProviderError, type CompleteOptions, type Fetch, type Message, type Provider } from './provider.js'

export interface Preset { id: string; name: string; base_url: string; local: boolean }

export const PRESETS: readonly Preset[] = [
  { id: 'opencode-zen', name: 'OpenCode', base_url: 'https://opencode.ai/inference/openai/v1', local: false },
  { id: 'opencode-go', name: 'OpenCode Go', base_url: 'https://opencode.ai/zen/go/v1', local: false },
  { id: 'anthropic', name: 'Anthropic', base_url: 'https://api.anthropic.com/v1', local: false },
  { id: 'openai', name: 'OpenAI', base_url: 'https://api.openai.com/v1', local: false },
  { id: 'xai', name: 'xAI', base_url: 'https://api.x.ai/v1', local: false },
  { id: 'google', name: 'Google', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai', local: false },
  { id: 'openrouter', name: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', local: false },
  { id: 'ollama', name: 'Ollama', base_url: 'http://127.0.0.1:11434/v1', local: true },
  { id: 'lmstudio', name: 'LM Studio', base_url: 'http://127.0.0.1:1234/v1', local: true },
]

const OPENCODE_OPENAI = 'https://opencode.ai/inference/openai/v1'
const OPENCODE_MODELS = 'https://opencode.ai/inference/v1/models'
const OPENCODE_MESSAGES = 'https://opencode.ai/inference/anthropic/v1/messages'
const TIMEOUT_MS = 120_000

const Url = z.string().max(300).refine((u) => /^https?:\/\/[^\s]+$/.test(u), 'must be an http(s) address')
export const ProviderEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
  kind: z.enum(['preset', 'custom']),
  name: z.string().min(1).max(80),
  base_url: z.union([Url, z.literal('')]),
  model: z.string().max(160).regex(/^[a-zA-Z0-9._:/@-]*$/).default(''),
  key_ref: z.string().max(60),
})
export type ProviderEntry = z.infer<typeof ProviderEntrySchema>
export const ProvidersSchema = z.object({ active: z.string().max(42), list: z.array(ProviderEntrySchema).max(40) })
export type Providers = z.infer<typeof ProvidersSchema>

export const keyRef = (id: string): string => `provider:${id}`
export const presetOf = (id: string): Preset | undefined => PRESETS.find((p) => p.id === id)

/** Every preset once, in the table's order, then the person's own; a stored entry keeps its model and address. */
export function normalised(stored: Providers | undefined, legacyModel?: string): Providers {
  const list: ProviderEntry[] = PRESETS.map((p) => {
    const kept = stored?.list.find((e) => e.id === p.id && e.kind === 'preset')
    const base = p.local && kept?.base_url ? kept.base_url : kept?.base_url === 'https://opencode.ai/zen/v1' && p.id === 'opencode-zen' ? kept.base_url : p.base_url
    return { id: p.id, kind: 'preset', name: p.name, base_url: base, model: kept?.model ?? (p.id === 'anthropic' ? legacyModel ?? '' : ''), key_ref: keyRef(p.id) }
  })
  for (const own of stored?.list ?? []) if (own.kind === 'custom' && !presetOf(own.id)) list.push({ ...own, key_ref: keyRef(own.id) })
  const active = list.some((e) => e.id === stored?.active) ? stored!.active : 'anthropic'
  return { active, list }
}

/** A custom entry's address may be anywhere; a preset's only where the table puts it, except Ollama and LM Studio. */
export function addressAllowed(entry: ProviderEntry): boolean {
  if (!entry.base_url) return false
  const preset = entry.kind === 'preset' ? presetOf(entry.id) : undefined
  if (preset && !preset.local) return entry.base_url === preset.base_url || (entry.id === 'opencode-zen' && entry.base_url === 'https://opencode.ai/zen/v1')
  return /^https?:\/\//.test(entry.base_url)
}

const loopback = (url: string): boolean => {
  try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname) } catch { return false }
}

export const needsKey = (entry: ProviderEntry): boolean => !(presetOf(entry.id)?.local ?? false)

function address(entry: ProviderEntry, route: string): string {
  if (entry.id === 'opencode-zen' && entry.base_url === OPENCODE_OPENAI) {
    if (route === '/models') return OPENCODE_MODELS
    if (route === '/messages') return OPENCODE_MESSAGES
  }
  return `${entry.base_url.replace(/\/+$/, '')}${route}`
}

function headers(entry: ProviderEntry, key: string | undefined, messages: boolean): Record<string, string> {
  if (key && !entry.base_url.startsWith('https://') && !loopback(entry.base_url)) {
    throw new ProviderError(`FormREC sends ${entry.name}'s key only over https or to this computer; change the address to https://`, 400)
  }
  const out: Record<string, string> = { 'content-type': 'application/json' }
  if (messages) out['anthropic-version'] = ANTHROPIC_VERSION
  if (key && entry.id === 'anthropic') out['x-api-key'] = key
  else if (key) out.authorization = `Bearer ${key}`
  return out
}

async function send(fetcher: Fetch, entry: ProviderEntry, url: string, init: RequestInit): Promise<unknown> {
  let res: Response
  try {
    res = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (error) {
    throw new ProviderError(`${entry.name} could not be reached: ${(error as Error).message}`)
  }
  const body: unknown = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = (body as { error?: unknown })?.error
    const said = typeof err === 'string' ? err : typeof (err as { message?: unknown })?.message === 'string' ? (err as { message: string }).message : ''
    throw new ProviderError(`${entry.name} answered ${res.status}${said ? `: ${said}` : ''}`, res.status === 401 ? 401 : 502)
  }
  return body
}

export interface ModelInfo { id: string; messages: boolean }
const listed = new Map<string, ModelInfo[]>()

function saysAnthropic(m: Record<string, unknown>): boolean {
  if (m.recommended_api === 'messages' || (m.api && typeof m.api === 'object' && 'messages' in m.api)) return true
  return ['owned_by', 'provider', 'type', 'format'].some((k) => typeof m[k] === 'string' && (m[k] as string).toLowerCase().includes('anthropic'))
}

export async function listModels(entry: ProviderEntry, key: string | undefined, fetcher: Fetch = fetch): Promise<ModelInfo[]> {
  if (!addressAllowed(entry)) throw new ProviderError(`${entry.name} has no usable address; set it in Settings, AI`, 400)
  const body = (await send(fetcher, entry, address(entry, '/models'), { headers: headers(entry, key, entry.id === 'anthropic') })) as { data?: unknown; models?: unknown }
  const rows = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : []
  const out = new Map<string, ModelInfo>()
  for (const row of rows as Record<string, unknown>[]) {
    const id = typeof row?.id === 'string' ? row.id : typeof row?.name === 'string' ? row.name : ''
    if (id) out.set(id.replace(/^models\//, ''), { id: id.replace(/^models\//, ''), messages: entry.id === 'anthropic' || saysAnthropic(row) })
  }
  const models = [...out.values()].sort((a, b) => a.id.localeCompare(b.id))
  listed.set(entry.base_url, models)
  return models
}

export type Wire = 'chat-completions' | 'responses' | 'messages'

export async function wireFor(entry: ProviderEntry, model: string, key: string | undefined, fetcher: Fetch = fetch): Promise<Wire> {
  if (entry.id === 'anthropic') return 'messages'
  if (entry.id !== 'opencode-zen') return 'chat-completions'
  if (model.startsWith('gpt-')) return 'responses'
  const known = listed.get(entry.base_url) ?? (await listModels(entry, key, fetcher).catch(() => []))
  return known.some((m) => m.id === model && m.messages) ? 'messages' : 'chat-completions'
}

function textOf(wire: Wire, body: unknown): string {
  const b = body as Record<string, unknown>
  if (wire === 'messages') {
    const parts = Array.isArray(b.content) ? (b.content as { type?: string; text?: string }[]) : []
    return parts.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('').trim()
  }
  if (wire === 'responses') {
    if (typeof b.output_text === 'string') return b.output_text.trim()
    const out = Array.isArray(b.output) ? (b.output as { content?: { type?: string; text?: string }[] }[]) : []
    return out.flatMap((o) => o.content ?? []).filter((c) => c.type === 'output_text').map((c) => c.text ?? '').join('').trim()
  }
  const choice = Array.isArray(b.choices) ? (b.choices[0] as { message?: { content?: unknown } }) : undefined
  return typeof choice?.message?.content === 'string' ? choice.message.content.trim() : ''
}

/** The chosen provider as the ai feature's Provider: complete and translate. Its id stays 'anthropic', the stored name of "a language model". */
export function modelProvider(entry: ProviderEntry, key: string | undefined, fetcher: Fetch = fetch): Provider {
  if (!addressAllowed(entry)) throw new ProviderError(`${entry.name} has no usable address; set it in Settings, AI`, 400)
  if (!entry.model) throw new ProviderError(`Choose a model for ${entry.name} in Settings, AI.`, 400)
  if (needsKey(entry) && !key) throw new ProviderError(`${entry.name} needs a key: add one in Settings, AI.`, 400)
  const complete = async (messages: Message[], opts: CompleteOptions = {}): Promise<string> => {
    const model = opts.model ?? entry.model
    const wire = await wireFor(entry, model, key, fetcher)
    const max = opts.maxTokens ?? 2048
    const body = wire === 'messages'
      ? { model, max_tokens: max, ...(opts.system ? { system: opts.system } : {}), messages }
      : wire === 'responses'
        ? { model, max_output_tokens: max, ...(opts.system ? { instructions: opts.system } : {}), input: messages }
        : { model, max_tokens: max, messages: [...(opts.system ? [{ role: 'system', content: opts.system }] : []), ...messages] }
    const route = wire === 'messages' ? '/messages' : wire === 'responses' ? '/responses' : '/chat/completions'
    const reply = await send(fetcher, entry, address(entry, route), { method: 'POST', headers: headers(entry, key, wire === 'messages'), body: JSON.stringify(body) })
    const text = textOf(wire, reply)
    if (!text) throw new ProviderError(`${entry.name} answered in a shape FormREC does not know.`)
    return text
  }
  return {
    id: 'anthropic',
    model: entry.model,
    complete,
    async translate(texts, to) {
      const numbered = texts.map((t, i) => `<text n="${i + 1}">\n${t}\n</text>`).join('\n')
      const out = await complete([{ role: 'user', content: `Translate each text into the language with the BCP 47 tag "${to}". Keep Markdown, timestamps and URLs as they are. Answer with the same <text n="..."> wrappers and nothing else.\n\n${numbered}` }], { maxTokens: 4096 })
      return texts.map((t, i) => new RegExp(`<text n="${i + 1}">\\n?([\\s\\S]*?)\\n?</text>`).exec(out)?.[1]?.trim() ?? t)
    },
  }
}

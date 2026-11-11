/**
 * The built-in embedder: deterministic hashed vectors, no model, no network, nothing to install. A text becomes 512
 * numbers from its word unigrams, word bigrams, character trigrams and a small table of concepts (ship, launch and
 * release are one concept), each weighted TF-IDF style, hashed into 512 slots with a sign (so collisions cancel on
 * average) and scaled to length 1, so the dot product of two vectors is their cosine.
 *
 * The IDF is a built-in prior, not the library's: stop words weigh 0 and longer words weigh more. A vector must not change
 * when some other recording is added, or every saved vector would be stale; that rules out corpus statistics here. This
 * is lexical similarity with stemming and a concept table, not a neural model: Ollama or an OpenAI-compatible server give
 * real semantic vectors when the person sets one up (provider.ts).
 */
import type { EmbeddingProvider, Fetch } from './provider.js'
import { OLLAMA_URL, ProviderError, isLoopbackUrl, ollamaEmbedder, openAiEmbedder } from './provider.js'
import type { EmbeddingSettings } from './schema.js'

export const BUILTIN_DIMS = 512
/** Bumped when the features or weights change: the model id changes with it and every index is rebuilt. */
export const BUILTIN_MODEL = `builtin:hash-${BUILTIN_DIMS}-v1`

const STOP_WORDS = new Set(`a about above after again all also am an and any are as at be been being but by can could did do does doing down during each
few for from further had has have having he her here hers him his how i if in into is it its just me more most my no nor not of off on once only or other our out over own
same she should so some such than that the their them then there these they this those through to too under until up us very was we were what when where which while who
whom why will with would you your yours really thing things like okay yeah um uh gonna wanna let lets get got go going make makes made one now`.split(/\s+/))

/** Words that mean about the same thing share one concept feature. */
const CONCEPTS: string[][] = [
  ['release', 'ship', 'launch', 'deploy', 'publish', 'rollout', 'rollout', 'deliver', 'version', 'go-live', 'golive'],
  ['deadline', 'due', 'cutoff', 'schedule', 'timeline', 'eta', 'date', 'when', 'soon', 'friday', 'monday', 'tomorrow'],
  ['fix', 'repair', 'resolve', 'patch', 'correct', 'bug', 'defect', 'issue', 'error', 'broken', 'fail', 'crash', 'problem'],
  ['decide', 'decision', 'agree', 'choose', 'pick', 'conclude', 'settle', 'approve', 'verdict'],
  ['cost', 'price', 'pricing', 'charge', 'fee', 'billing', 'bill', 'invoice', 'expensive', 'cheap', 'budget', 'payment', 'pay', 'money', 'subscription'],
  ['customer', 'client', 'user', 'buyer', 'account', 'person', 'people', 'audience'],
  ['team', 'colleague', 'group', 'staff', 'department', 'coworker', 'everyone'],
  ['meeting', 'call', 'sync', 'standup', 'huddle', 'discussion', 'talk'],
  ['task', 'todo', 'action', 'assignment', 'chore', 'ticket', 'work'],
  ['security', 'secure', 'password', 'credential', 'login', 'authentication', 'auth', 'permission', 'access', 'privacy', 'encrypt'],
  ['slow', 'performance', 'speed', 'fast', 'latency', 'lag', 'optimize', 'quick', 'delay'],
  ['design', 'layout', 'style', 'look', 'ui', 'interface', 'visual', 'mockup', 'screen', 'page'],
  ['record', 'capture', 'film', 'screencast', 'video', 'clip', 'footage'],
  ['test', 'verify', 'check', 'validate', 'qa', 'confirm', 'review'],
  ['start', 'begin', 'open', 'kickoff', 'initiate', 'launch'],
  ['end', 'finish', 'complete', 'done', 'wrap', 'close', 'conclude'],
  ['change', 'modify', 'update', 'edit', 'alter', 'adjust', 'revise', 'tweak'],
  ['remove', 'delete', 'drop', 'discard', 'erase', 'eliminate'],
  ['add', 'create', 'introduce', 'build', 'implement', 'insert'],
  ['plan', 'roadmap', 'strategy', 'goal', 'objective', 'target', 'milestone', 'priority'],
  ['explain', 'describe', 'walk', 'show', 'demonstrate', 'tour', 'overview', 'introduce'],
  ['email', 'mail', 'message', 'send', 'notify', 'notification', 'announce'],
  ['error', 'exception', 'warning', 'stack', 'trace', 'log'],
  ['database', 'data', 'table', 'record', 'storage', 'query', 'sql'],
  ['reason', 'because', 'cause', 'why', 'explanation', 'rationale'],
]
const CONCEPT_OF = new Map<string, number>()
CONCEPTS.forEach((group, i) => group.forEach((w) => { if (!CONCEPT_OF.has(w)) CONCEPT_OF.set(w, i) }))

/** A light stemmer: plural, past and progressive endings, so "shipping", "shipped" and "ships" meet. */
export function stem(w: string): string {
  if (w.length <= 3) return w
  let s = w
  if (s.endsWith('ies') && s.length > 4) s = `${s.slice(0, -3)}y`
  else if (s.endsWith('sses')) s = s.slice(0, -2)
  else if (s.endsWith('ing') && s.length > 5) s = s.slice(0, -3)
  else if (s.endsWith('ed') && s.length > 4) s = s.slice(0, -2)
  else if (s.endsWith('ly') && s.length > 5) s = s.slice(0, -2)
  else if (s.endsWith('es') && s.length > 4 && /(s|x|z|ch|sh)es$/.test(s)) s = s.slice(0, -2)
  else if (s.endsWith('s') && !s.endsWith('ss') && s.length > 3) s = s.slice(0, -1)
  if (s.length > 4 && /([^aeiou])\1$/.test(s)) s = s.slice(0, -1)
  if (s.length > 3 && s.endsWith('e')) s = s.slice(0, -1)
  return s
}

function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

const idf = (word: string): number => (STOP_WORDS.has(word) ? 0 : 1 + Math.min(word.length, 12) / 6)

/** The text as stems with their weights, stop words kept (weight 0) so bigrams can skip them. */
function tokens(text: string): { stem: string; raw: string; weight: number }[] {
  const out: { stem: string; raw: string; weight: number }[] = []
  for (const raw of text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue
    out.push({ stem: stem(raw), raw, weight: idf(raw) })
  }
  return out
}

/** One text as a vector of length 1 (or all zeros for a text with nothing to say). */
export function hashVector(text: string, dims = BUILTIN_DIMS): Float32Array {
  const features = new Map<string, number>()
  const add = (feature: string, weight: number): void => {
    if (weight > 0) features.set(feature, (features.get(feature) ?? 0) + weight)
  }
  const toks = tokens(text)
  const counts = new Map<string, number>()
  for (const t of toks) if (t.weight > 0) counts.set(t.stem, (counts.get(t.stem) ?? 0) + 1)
  const content = toks.filter((t) => t.weight > 0)
  const seen = new Set<string>()
  for (const t of content) {
    if (seen.has(t.stem)) continue
    seen.add(t.stem)
    const tf = 1 + Math.log(counts.get(t.stem) ?? 1)
    add(`w:${t.stem}`, tf * t.weight)
    const concept = CONCEPT_OF.get(t.raw) ?? CONCEPT_OF.get(t.stem)
    if (concept !== undefined) add(`c:${concept}`, tf * 2.2)
    if (t.raw.length >= 4) {
      const padded = `^${t.stem}$`
      const grams = padded.length - 2
      for (let i = 0; i < grams; i++) add(`g:${padded.slice(i, i + 3)}`, (0.2 * tf * t.weight) / Math.sqrt(grams))
    }
  }
  for (let i = 0; i + 1 < content.length; i++) add(`b:${content[i]!.stem} ${content[i + 1]!.stem}`, 0.5 * Math.sqrt(content[i]!.weight * content[i + 1]!.weight))
  const v = new Float32Array(dims)
  for (const [feature, weight] of features) {
    const h = fnv1a(feature)
    v[h % dims]! += (h & 0x80000000) === 0 ? weight : -weight
  }
  return normalise(v)
}

export function normalise(v: Float32Array): Float32Array {
  let sum = 0
  for (let i = 0; i < v.length; i++) sum += v[i]! * v[i]!
  if (sum === 0) return v
  const n = Math.sqrt(sum)
  for (let i = 0; i < v.length; i++) v[i]! /= n
  return v
}

/** Cosine similarity. Vectors from the built-in embedder are unit length; others are normalised here. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb)
}

export function builtinEmbedder(): EmbeddingProvider {
  return { id: 'builtin', model: BUILTIN_MODEL, embed: (texts) => Promise.resolve(texts.map((t) => hashVector(t))) }
}

/** The embedder Settings, AI asks for. A missing model or URL is a clear error, not a silent fallback to other vectors. */
export function embedderFor(settings: EmbeddingSettings, fetcher?: Fetch): EmbeddingProvider {
  if (settings.provider === 'ollama') {
    if (!settings.model) throw new ProviderError('Name an Ollama embedding model in Settings, AI (for example nomic-embed-text or all-minilm).', 400)
    const url = settings.url ?? OLLAMA_URL
    if (!isLoopbackUrl(url)) throw new ProviderError('Ollama must run on this computer: the URL has to be localhost or 127.0.0.1.', 400)
    return ollamaEmbedder(settings.model, url, fetcher)
  }
  if (settings.provider === 'openai') {
    if (!settings.url) throw new ProviderError('Set the URL of the embeddings server in Settings, AI (for example http://127.0.0.1:8080).', 400)
    return openAiEmbedder(settings.model ?? 'default', settings.url, fetcher)
  }
  return builtinEmbedder()
}

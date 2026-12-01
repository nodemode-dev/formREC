/**
 * The embedders of search inside recordings: the built-in hashed vectors (paraphrases score above unrelated text, vectors
 * are deterministic and unit length), and the Ollama and OpenAI-compatible providers against local servers that check the
 * request shapes their documentation gives (Ollama POST /api/embed { model, input } -> { embeddings }; llama-server and
 * LM Studio POST /v1/embeddings { model, input, encoding_format } -> { data: [{ embedding, index }] }).
 */
import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { BUILTIN_DIMS, BUILTIN_MODEL, builtinEmbedder, cosine, embedderFor, hashVector } from '../src/features/ai/embed.js'
import { ProviderError, baseUrl, ollamaEmbedder, openAiEmbedder } from '../src/features/ai/provider.js'

// [question, a paraphrase of the sentence it asks about, unrelated text]
const SET: [string, string, string][] = [
  ['When are we shipping the new version?', 'The release is planned for Friday.', 'My cat knocked a glass off the kitchen table.'],
  ['How much does the subscription cost?', 'The pricing is nine dollars a month per person.', 'We walked along the beach and watched the sunset.'],
  ['Who decided to drop the old login page?', 'We agreed to remove the legacy sign-in screen.', 'The coffee machine on the second floor is broken again.'],
  ['What caused the app to crash on startup?', 'The error came from a broken configuration file that made the program fail.', 'Remember to water the plants before the weekend.'],
  ['Where do I change the password?', 'Open the security settings and update your credentials there.', 'The marathon starts at nine in the morning downtown.'],
  ['Why is the dashboard so slow?', 'Performance dropped because the query takes too long to answer.', 'She baked a lemon cake for the birthday party.'],
  ['What did the team agree to do about the invoice?', 'Everyone decided the billing statement will be sent on Monday.', 'The mountain trail was covered in fresh snow.'],
]

describe('the built-in embedder', () => {
  it('scores a paraphrase above unrelated text for every question in a fixed set', () => {
    for (const [question, paraphrase, unrelated] of SET) {
      const q = hashVector(question)
      const near = cosine(q, hashVector(paraphrase))
      const far = cosine(q, hashVector(unrelated))
      expect(near, question).toBeGreaterThan(far + 0.05)
    }
  })

  it('makes unit-length vectors of 512 numbers, the same ones every time', async () => {
    const a = hashVector('Open the settings dialog from the gear.')
    expect(a).toHaveLength(BUILTIN_DIMS)
    expect(Math.hypot(...a)).toBeCloseTo(1, 5)
    expect(Array.from(hashVector('Open the settings dialog from the gear.'))).toEqual(Array.from(a))
    expect(cosine(a, a)).toBeCloseTo(1, 5)
    expect(Math.hypot(...hashVector('um uh the a of'))).toBe(0)
    const e = builtinEmbedder()
    expect(e.model).toBe(BUILTIN_MODEL)
    expect(Array.from((await e.embed(['Open the settings dialog from the gear.']))[0]!)).toEqual(Array.from(a))
  })

  it('does not change when other text exists (no corpus statistics)', () => {
    const before = Array.from(hashVector('release date for the billing page'))
    hashVector('completely different text about gardening')
    expect(Array.from(hashVector('release date for the billing page'))).toEqual(before)
  })
})

let servers: http.Server[] = []
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
  servers = []
})

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: any }

async function serve(handler: (seen: Seen) => { status?: number; json: unknown }): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const entry: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: text ? JSON.parse(text) : undefined }
      seen.push(entry)
      const out = handler(entry)
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.json))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  servers.push(server)
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}

describe('the Ollama provider', () => {
  it('posts { model, input } to /api/embed and reads { embeddings }', async () => {
    const s = await serve((r) => ({ json: { model: r.body.model, embeddings: (r.body.input as string[]).map((t, i) => [t.length, i, 1]), total_duration: 1, load_duration: 1, prompt_eval_count: 1 } }))
    const e = ollamaEmbedder('nomic-embed-text', s.url)
    expect(e.model).toBe('ollama:nomic-embed-text')
    const out = await e.embed(['hello', 'hello world'])
    expect(out.map((v) => Array.from(v))).toEqual([[5, 0, 1], [11, 1, 1]])
    expect(s.seen).toHaveLength(1)
    expect(s.seen[0]).toMatchObject({ method: 'POST', url: '/api/embed', body: { model: 'nomic-embed-text', input: ['hello', 'hello world'] } })
    expect(s.seen[0]!.headers['content-type']).toContain('application/json')
  })

  it('says what went wrong when the server errors, answers the wrong count, or is not there', async () => {
    const missing = await serve(() => ({ status: 404, json: { error: 'model "nope" not found, try pulling it first' } }))
    await expect(ollamaEmbedder('nope', missing.url).embed(['x'])).rejects.toThrow(/answered 404: model "nope" not found/)
    const short = await serve(() => ({ json: { embeddings: [[1, 2]] } }))
    await expect(ollamaEmbedder('m', short.url).embed(['a', 'b'])).rejects.toThrow(/1 vectors for 2 texts/)
    const odd = await serve(() => ({ json: { vectors: [] } }))
    await expect(ollamaEmbedder('m', odd.url).embed(['a'])).rejects.toBeInstanceOf(ProviderError)
    const closed = await serve(() => ({ json: {} }))
    await Promise.all(servers.map((x) => new Promise((r) => x.close(r))))
    servers = []
    await expect(ollamaEmbedder('m', closed.url).embed(['a'])).rejects.toThrow(/could not be reached/)
  })
})

describe('the OpenAI-compatible provider (llama-server, LM Studio)', () => {
  it('posts { model, input, encoding_format } to /v1/embeddings and reads data[].embedding in index order', async () => {
    const s = await serve((r) => ({ json: { object: 'list', model: r.body.model, data: (r.body.input as string[]).map((t, i) => ({ object: 'embedding', index: i, embedding: [i + 1, t.length] })).reverse(), usage: { prompt_tokens: 1, total_tokens: 1 } } }))
    const e = openAiEmbedder('bge-small', s.url)
    expect(e.model).toBe('openai:bge-small')
    const out = await e.embed(['abc', 'de'])
    expect(out.map((v) => Array.from(v))).toEqual([[1, 3], [2, 2]])
    expect(s.seen[0]).toMatchObject({ method: 'POST', url: '/v1/embeddings', body: { model: 'bge-small', input: ['abc', 'de'], encoding_format: 'float' } })
  })

  it('takes the URL with or without /v1 and a trailing slash', async () => {
    expect(baseUrl('http://127.0.0.1:8080/v1/')).toBe('http://127.0.0.1:8080')
    expect(baseUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    const s = await serve(() => ({ json: { data: [{ embedding: [1, 0], index: 0 }] } }))
    await openAiEmbedder('m', `${s.url}/v1`).embed(['x'])
    expect(s.seen[0]!.url).toBe('/v1/embeddings')
  })

  it('refuses an answer in another shape', async () => {
    const s = await serve(() => ({ json: { embeddings: [[1]] } }))
    await expect(openAiEmbedder('m', s.url).embed(['x'])).rejects.toThrow(/shape FormREC does not know/)
  })
})

describe('choosing the embedder from Settings', () => {
  it('is the built-in one by default, and asks for what the others need', () => {
    expect(embedderFor({ provider: 'builtin' }).id).toBe('builtin')
    expect(() => embedderFor({ provider: 'ollama' })).toThrow(/Name an Ollama embedding model/)
    expect(() => embedderFor({ provider: 'ollama', model: 'all-minilm', url: 'http://example.com:11434' })).toThrow(/has to be localhost/)
    expect(embedderFor({ provider: 'ollama', model: 'all-minilm' }).model).toBe('ollama:all-minilm')
    expect(() => embedderFor({ provider: 'openai' })).toThrow(/Set the URL/)
    expect(embedderFor({ provider: 'openai', url: 'http://192.168.1.5:1234', model: 'x' }).model).toBe('openai:x')
  })
})

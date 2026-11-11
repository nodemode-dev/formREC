/**
 * Local BigQuery and Snowflake servers for the analytics tests. They check what each vendor documents and record what
 * they received:
 *  - BigQuery: the service account token endpoint (grant_type jwt-bearer, an RS256 assertion verified against the key's
 *    public half, iss/scope/aud/iat/exp), datasets.get/insert, the jobs.insert media upload (multipart/related, a JSON
 *    metadata part then the data part), the query job, jobs.get polling.
 *    https://developers.google.com/identity/protocols/oauth2/service-account
 *    https://docs.cloud.google.com/bigquery/docs/reference/api-uploads
 *  - Snowflake: POST /api/v2/statements with a key-pair JWT (iss ACCOUNT.USER.SHA256:fingerprint, sub, exp within an
 *    hour, the KEYPAIR_JWT token type header), bindings, a 202 answer polled by statementHandle, a 422 error.
 *    https://docs.snowflake.com/en/developer-guide/sql-api/authenticating
 *    https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests
 */
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Keys { privatePem: string; publicPem: string }

export function rsaKeys(): Keys {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }
}

export interface Jwt { header: Record<string, unknown>; claims: Record<string, any>; valid: boolean }

export function checkJwt(token: string, publicPem: string): Jwt {
  const [h, c, s] = token.split('.')
  const valid = verify('RSA-SHA256', Buffer.from(`${h}.${c}`), createPublicKey(publicPem), Buffer.from(s ?? '', 'base64url'))
  return { header: JSON.parse(Buffer.from(h ?? '', 'base64url').toString()), claims: JSON.parse(Buffer.from(c ?? '', 'base64url').toString()), valid }
}

export const fingerprintOf = (publicPem: string): string => `SHA256:${createHash('sha256').update(createPublicKey(publicPem).export({ type: 'spki', format: 'der' })).digest('base64')}`

function listen(handler: http.RequestListener): Promise<{ server: http.Server; base: string }> {
  const server = http.createServer(handler)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })))
}

async function bodyOf(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks)
}

const json = (res: http.ServerResponse, status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }

// ---------------------------------------------------------------- BigQuery

export interface FakeBigQuery {
  base: string
  keys: Keys
  tokenRequests: { grantType: string; jwt: Jwt }[]
  datasetsCreated: Record<string, any>[]
  uploads: { query: URLSearchParams; contentType: string; auth: string; meta: any; data: string }[]
  queries: { auth: string; body: any }[]
  polls: number
  /** Make the job with this destination table id (or any query job when 'query') finish with an error. */
  failJob?: { tableId?: string; query?: boolean; message: string }
  datasetExists: boolean
  stop(): Promise<void>
}

export async function startFakeBigQuery(opts: { project?: string; dataset?: string; datasetExists?: boolean } = {}): Promise<FakeBigQuery> {
  const project = opts.project ?? 'my-project-123'
  const dataset = opts.dataset ?? 'formrec'
  const keys = rsaKeys()
  const jobs = new Map<string, { polls: number; error?: string }>()
  const fake: FakeBigQuery = { base: '', keys, tokenRequests: [], datasetsCreated: [], uploads: [], queries: [], polls: 0, datasetExists: opts.datasetExists ?? false, stop: async () => undefined }
  const { server, base } = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const auth = String(req.headers['authorization'] ?? '')
    const body = await bodyOf(req)
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(body.toString())
      const jwt = checkJwt(form.get('assertion') ?? '', keys.publicPem)
      fake.tokenRequests.push({ grantType: form.get('grant_type') ?? '', jwt })
      if (!jwt.valid || form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return json(res, 400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' })
      return json(res, 200, { access_token: 'ya29.fake-token', expires_in: 3600, token_type: 'Bearer' })
    }
    if (auth !== 'Bearer ya29.fake-token') return json(res, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.' } })
    const p = `/bigquery/v2/projects/${project}`
    if (url.pathname === `${p}/datasets/${dataset}` && req.method === 'GET') return fake.datasetExists ? json(res, 200, { id: `${project}:${dataset}` }) : json(res, 404, { error: { code: 404, message: `Not found: Dataset ${project}:${dataset}` } })
    if (url.pathname === `${p}/datasets` && req.method === 'POST') {
      fake.datasetsCreated.push(JSON.parse(body.toString()))
      fake.datasetExists = true
      return json(res, 200, { id: `${project}:${dataset}` })
    }
    if (url.pathname === `/upload/bigquery/v2/projects/${project}/jobs` && req.method === 'POST') {
      const contentType = String(req.headers['content-type'] ?? '')
      const boundary = /boundary=(.+)$/.exec(contentType)?.[1] ?? ''
      const parts = body.toString().split(`--${boundary}`).slice(1, -1).map((s) => s.replace(/^\r\n/, '').replace(/\r\n$/, ''))
      const [metaPart, dataPart] = parts.map((s) => { const i = s.indexOf('\r\n\r\n'); return { headers: s.slice(0, i), body: s.slice(i + 4) } })
      const meta = JSON.parse(metaPart!.body)
      fake.uploads.push({ query: url.searchParams, contentType, auth, meta: { ...meta, _metaHeaders: metaPart!.headers, _dataHeaders: dataPart!.headers, _parts: parts.length }, data: dataPart!.body })
      const id = meta.jobReference.jobId as string
      jobs.set(id, { polls: 0, ...(fake.failJob?.tableId === meta.configuration.load.destinationTable.tableId ? { error: fake.failJob.message } : {}) })
      return json(res, 200, { jobReference: meta.jobReference, status: { state: 'RUNNING' } })
    }
    if (url.pathname === `${p}/jobs` && req.method === 'POST') {
      const parsed = JSON.parse(body.toString())
      fake.queries.push({ auth, body: parsed })
      jobs.set(parsed.jobReference.jobId, { polls: 0, ...(fake.failJob?.query ? { error: fake.failJob.message } : {}) })
      return json(res, 200, { jobReference: parsed.jobReference, status: { state: 'RUNNING' } })
    }
    const m = new RegExp(`^${p}/jobs/([A-Za-z0-9_-]+)$`).exec(url.pathname)
    if (m && req.method === 'GET') {
      const job = jobs.get(m[1]!)
      if (!job) return json(res, 404, { error: { message: 'job not found' } })
      job.polls++
      fake.polls++
      if (job.polls < 2) return json(res, 200, { jobReference: { jobId: m[1] }, status: { state: 'RUNNING' } })
      return json(res, 200, { jobReference: { jobId: m[1] }, status: job.error ? { state: 'DONE', errorResult: { reason: 'invalid', message: job.error } } : { state: 'DONE' } })
    }
    return json(res, 404, { error: { message: `unexpected ${req.method} ${url.pathname}` } })
  })
  fake.base = base
  fake.stop = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) })
  return fake
}

export function serviceAccountKey(fake: FakeBigQuery, email = 'formrec@my-project-123.iam.gserviceaccount.com'): string {
  return JSON.stringify({ type: 'service_account', project_id: 'my-project-123', private_key_id: 'abc123', private_key: fake.keys.privatePem, client_email: email, token_uri: `${fake.base}/token` })
}

// ---------------------------------------------------------------- Snowflake

export interface SnowflakeRequest {
  headers: http.IncomingHttpHeaders
  query: URLSearchParams
  jwt: Jwt
  body: { statement: string; timeout?: number; database?: string; schema?: string; warehouse?: string; role?: string; bindings?: Record<string, { type: string; value: string }> }
}

export interface FakeSnowflake {
  base: string
  keys: Keys
  requests: SnowflakeRequest[]
  polled: string[]
  /** A statement matching this is answered 422. */
  failOn?: RegExp
  stop(): Promise<void>
}

export async function startFakeSnowflake(): Promise<FakeSnowflake> {
  const keys = rsaKeys()
  const fake: FakeSnowflake = { base: '', keys, requests: [], polled: [], stop: async () => undefined }
  let handle = 0
  const { server, base } = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const token = String(req.headers['authorization'] ?? '').replace(/^Bearer /, '')
    const jwt = checkJwt(token || 'a.b.c', keys.publicPem)
    const body = await bodyOf(req)
    if (url.pathname === '/api/v2/statements' && req.method === 'POST') {
      const parsed = JSON.parse(body.toString())
      fake.requests.push({ headers: req.headers, query: url.searchParams, jwt, body: parsed })
      if (!jwt.valid) return json(res, 401, { message: 'JWT token is invalid.', code: '390144' })
      if (fake.failOn?.test(parsed.statement)) return json(res, 422, { code: '002003', message: 'SQL compilation error: Object does not exist or not authorized.', sqlState: '42S02', statementHandle: 'h-failed' })
      // The first statement of every run is accepted and finished later, to exercise polling.
      if (fake.requests.length === 1) {
        const id = `handle-${++handle}`
        return json(res, 202, { code: '333334', message: 'Asynchronous execution in progress.', statementHandle: id, statementStatusUrl: `/api/v2/statements/${id}` })
      }
      return json(res, 200, { code: '090001', message: 'Statement executed successfully.', statementHandle: `handle-${++handle}`, resultSetMetaData: { numRows: 0 }, data: [] })
    }
    const m = /^\/api\/v2\/statements\/(handle-\d+)$/.exec(url.pathname)
    if (m && req.method === 'GET') {
      fake.polled.push(m[1]!)
      return json(res, 200, { code: '090001', message: 'Statement executed successfully.', statementHandle: m[1], data: [] })
    }
    return json(res, 404, { message: `unexpected ${req.method} ${url.pathname}` })
  })
  fake.base = base
  fake.stop = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) })
  return fake
}

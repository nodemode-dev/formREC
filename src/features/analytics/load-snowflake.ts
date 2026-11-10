/**
 * The Snowflake load, over the SQL API v2 with key-pair authentication, no driver.
 *
 * Auth (https://docs.snowflake.com/en/developer-guide/sql-api/authenticating): an RS256 JWT whose iss is
 * <ACCOUNT>.<USER>.SHA256:<fingerprint of the public key> and sub <ACCOUNT>.<USER> (account and user upper case, a
 * region or cloud suffix left out, periods in an organisation-account name written as hyphens), exp within an hour,
 * sent as "Authorization: Bearer <jwt>" with "X-Snowflake-Authorization-Token-Type: KEYPAIR_JWT". The person adds the
 * public key to their user once (ALTER USER ... SET RSA_PUBLIC_KEY); the private key stays in FormRec, write-only.
 *
 * Statements (https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests): POST
 * https://<account>.snowflakecomputing.com/api/v2/statements with { statement, timeout, database, schema, warehouse,
 * role, bindings } where bindings are { "1": { type, value } } for each "?"; a 202 answer is polled at its
 * statementHandle until 200 (handling-responses), a 422 is an error. The SQL API cannot PUT a file, so rows go in as
 * bound VALUES, a few hundred per statement: facts through a MERGE on the primary key (the latest row per key wins),
 * dimensions by TRUNCATE and INSERT. For a very large first history, export CSV files and use COPY INTO instead.
 * Every bound value is sent as TEXT and cast in the statement; a null is written as NULL in the SQL, never bound.
 */
import { randomUUID } from 'node:crypto'
import { isLoopback, nonKey, targetName, type Fetcher, type Loader } from './load.js'
import { publicKeyFingerprint, signJwt } from './jwt.js'
import type { ColumnType, Row, TableSpec } from './schema.js'
import type { Target } from './store.js'

const TYPES: Record<ColumnType, string> = { text: 'VARCHAR', integer: 'NUMBER(38,0)', float: 'FLOAT', boolean: 'BOOLEAN', timestamp: 'TIMESTAMP_TZ' }
const q = (name: string): string => `"${name.toUpperCase().replace(/"/g, '""')}"`
const MAX_BINDINGS = 1000

/** The account as the JWT names it: upper case, a locator without its region or cloud parts (no periods are left). */
export function jwtAccount(account: string): string {
  const host = account.replace(/\.snowflakecomputing\.com$/i, '')
  return host.split('.')[0]!.toUpperCase()
}

export function createSql(spec: TableSpec, table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${q(table)} (${spec.columns.map((c) => `${q(c.name)} ${TYPES[c.type]}`).join(', ')}, PRIMARY KEY (${spec.key.map(q).join(', ')}))`
}

function cast(type: ColumnType, ref: string): string {
  if (type === 'integer') return `${ref}::NUMBER(38,0)`
  if (type === 'float') return `${ref}::FLOAT`
  if (type === 'boolean') return `${ref}::BOOLEAN`
  if (type === 'timestamp') return `TO_TIMESTAMP_TZ(${ref})`
  return ref
}

/** `SELECT ... FROM VALUES (?, NULL, ?), ...` and its bindings, for one slice of rows. */
export function valuesSelect(spec: TableSpec, rows: readonly Row[]): { sql: string; bindings: Record<string, { type: 'TEXT'; value: string }> } {
  const bindings: Record<string, { type: 'TEXT'; value: string }> = {}
  let n = 0
  const tuples = rows.map((r) => `(${spec.columns.map((c) => {
    const v = r[c.name]
    if (v === null || v === undefined) return 'NULL'
    bindings[String(++n)] = { type: 'TEXT', value: String(v) }
    return '?'
  }).join(', ')})`)
  const select = spec.columns.map((c, i) => `${cast(c.type, `column${i + 1}`)} AS ${q(c.name)}`).join(', ')
  return { sql: `SELECT ${select} FROM VALUES ${tuples.join(', ')}`, bindings }
}

export function mergeSql(spec: TableSpec, table: string, source: string): string {
  const on = spec.key.map((k) => `t.${q(k)} = s.${q(k)}`).join(' AND ')
  const set = nonKey(spec).map((c) => `t.${q(c.name)} = s.${q(c.name)}`).join(', ')
  return `MERGE INTO ${q(table)} t USING (${source}) s ON ${on} WHEN MATCHED THEN UPDATE SET ${set} WHEN NOT MATCHED THEN INSERT (${spec.columns.map((c) => q(c.name)).join(', ')}) VALUES (${spec.columns.map((c) => `s.${q(c.name)}`).join(', ')})`
}

export interface SnowflakeOptions {
  fetcher: Fetcher
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
}

export function snowflakeLoader(target: Extract<Target, { kind: 'snowflake' }>, privateKey: string, passphrase: string | undefined, opts: SnowflakeOptions): Loader {
  const now = opts.now ?? (() => new Date())
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const base = (target.baseUrl ?? `https://${target.account.replace(/\.snowflakecomputing\.com$/i, '')}.snowflakecomputing.com`).replace(/\/+$/, '')
  if (!base.startsWith('https://') && !(base.startsWith('http://') && isLoopback(new URL(base).hostname))) throw new Error('the Snowflake address must be https')

  return async (tables, done) => {
    const account = jwtAccount(target.account)
    const user = target.user.toUpperCase()
    const iat = Math.floor(now().getTime() / 1000)
    const jwt = signJwt({ iss: `${account}.${user}.${publicKeyFingerprint(privateKey, passphrase)}`, sub: `${account}.${user}`, iat, exp: iat + 3300 }, privateKey, passphrase)
    const headers = {
      Authorization: `Bearer ${jwt}`, 'X-Snowflake-Authorization-Token-Type': 'KEYPAIR_JWT',
      'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'FormRec-analytics/1',
    }
    const answer = async (r: { status: number; text(): Promise<string> }): Promise<{ status: number; json: any }> => {
      const text = await r.text()
      try { return { status: r.status, json: text ? JSON.parse(text) : {} } } catch { return { status: r.status, json: { message: text.slice(0, 200) } } }
    }
    const run = async (statement: string, bindings?: Record<string, unknown>): Promise<void> => {
      let r = await answer(await opts.fetcher(`${base}/api/v2/statements?requestId=${randomUUID()}`, {
        method: 'POST', headers,
        body: JSON.stringify({
          statement, timeout: 120, database: target.database, schema: target.schema,
          ...(target.warehouse ? { warehouse: target.warehouse } : {}), ...(target.role ? { role: target.role } : {}), ...(bindings && Object.keys(bindings).length ? { bindings } : {}),
        }),
      }))
      for (let i = 0; r.status === 202 && i < 300; i++) {
        await sleep(1000)
        const url = typeof r.json?.statementStatusUrl === 'string' ? `${base}${r.json.statementStatusUrl}` : `${base}/api/v2/statements/${r.json?.statementHandle}`
        r = await answer(await opts.fetcher(url, { method: 'GET', headers }))
      }
      if (r.status !== 200) throw new Error(`Snowflake refused a statement (${r.status}): ${r.json?.message ?? 'no message'}${r.json?.code ? ` [${r.json.code}]` : ''}`)
    }

    for (const { spec, rows } of tables) {
      const table = targetName(target.prefix, spec.name)
      await run(createSql(spec, table))
      if (spec.kind === 'dimension') await run(`TRUNCATE TABLE ${q(table)}`)
      const per = Math.max(1, Math.floor(MAX_BINDINGS / spec.columns.length))
      for (let i = 0; i < rows.length; i += per) {
        const { sql, bindings } = valuesSelect(spec, rows.slice(i, i + per))
        await run(spec.kind === 'fact' ? mergeSql(spec, table, sql) : `INSERT INTO ${q(table)} (${spec.columns.map((c) => q(c.name)).join(', ')}) ${sql}`, bindings)
      }
      await done(spec.name, rows.length)
    }
  }
}

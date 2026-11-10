/**
 * The PostgreSQL load: for each table, in one transaction, create the schema and table when missing, then COPY the
 * rows in with the wire protocol in pg.ts (https://www.postgresql.org/docs/current/sql-copy.html, FORMAT csv). Facts go
 * through a temporary table and an INSERT ... ON CONFLICT (key) DO UPDATE, so the table always holds the latest row
 * per key (https://www.postgresql.org/docs/current/sql-insert.html); dimensions are truncated and copied whole.
 *
 * Why the wire protocol and not an HTTP gateway: PostgreSQL has no HTTP interface to depend on, the protocol parts a
 * load needs are small and documented (pg.ts, tested against a server that checks the SCRAM proof), and the person
 * keeps their credentials on this computer instead of handing them to a go-between.
 */
import type { ColumnType, TableSpec } from './schema.js'
import { csvLine } from './encode.js'
import { PgConnection, type PgOptions } from './pg.js'
import { isLoopback, nonKey, targetName, type Loader } from './load.js'
import type { Target } from './store.js'

const TYPES: Record<ColumnType, string> = { text: 'TEXT', integer: 'BIGINT', float: 'DOUBLE PRECISION', boolean: 'BOOLEAN', timestamp: 'TIMESTAMPTZ' }
const q = (name: string): string => `"${name.replace(/"/g, '""')}"`

export function createTableSql(spec: TableSpec, schema: string, table: string): string {
  const cols = spec.columns.map((c) => `${q(c.name)} ${TYPES[c.type]}${spec.key.includes(c.name) ? ' NOT NULL' : ''}`)
  return `CREATE TABLE IF NOT EXISTS ${q(schema)}.${q(table)} (${cols.join(', ')}, PRIMARY KEY (${spec.key.map(q).join(', ')}))`
}

export function upsertSql(spec: TableSpec, schema: string, table: string, stage: string): string {
  const cols = spec.columns.map((c) => q(c.name)).join(', ')
  const set = nonKey(spec).map((c) => `${q(c.name)} = EXCLUDED.${q(c.name)}`).join(', ')
  return `INSERT INTO ${q(schema)}.${q(table)} (${cols}) SELECT ${cols} FROM ${q(stage)} ON CONFLICT (${spec.key.map(q).join(', ')}) DO UPDATE SET ${set}`
}

export function postgresLoader(target: Extract<Target, { kind: 'postgres' }>, password: string, connect: (o: PgOptions) => Promise<PgConnection> = PgConnection.connect): Loader {
  return async (tables, done) => {
    if (target.tls === 'off' && !isLoopback(target.host)) throw new Error('TLS can be turned off only for a database on this computer')
    const db = await connect({ host: target.host, port: target.port, user: target.user, password, database: target.database, tls: target.tls, ...(target.caCert ? { caCert: target.caCert } : {}) })
    try {
      for (const { spec, rows } of tables) {
        const name = targetName(target.prefix, spec.name)
        const cols = spec.columns.map((c) => q(c.name)).join(', ')
        await db.query('BEGIN')
        try {
          await db.query(`CREATE SCHEMA IF NOT EXISTS ${q(target.schema)}`)
          await db.query(createTableSql(spec, target.schema, name))
          const rowsCsv = function* () { for (const r of rows) yield csvLine(spec, r, 'load') }
          if (spec.kind === 'fact') {
            const stage = `formrec_stage_${spec.name}`
            await db.query(`CREATE TEMP TABLE ${q(stage)} (LIKE ${q(target.schema)}.${q(name)} INCLUDING DEFAULTS) ON COMMIT DROP`)
            await db.copyIn(`COPY ${q(stage)} (${cols}) FROM STDIN WITH (FORMAT csv)`, rowsCsv())
            await db.query(upsertSql(spec, target.schema, name, stage))
          } else {
            await db.query(`TRUNCATE ${q(target.schema)}.${q(name)}`)
            await db.copyIn(`COPY ${q(target.schema)}.${q(name)} (${cols}) FROM STDIN WITH (FORMAT csv)`, rowsCsv())
          }
          await db.query('COMMIT')
        } catch (error) {
          await db.query('ROLLBACK').catch(() => undefined)
          throw error
        }
        await done(spec.name, rows.length)
      }
    } finally {
      db.close()
    }
  }
}

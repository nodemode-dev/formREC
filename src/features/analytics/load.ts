/**
 * What a warehouse loader is given and what it must do. A loader takes the tables of one run and loads each in turn,
 * calling `done` after a table is fully loaded (the runner moves that table's cursor then, never before), so a run that
 * fails halfway keeps the tables it finished and repeats the rest next time. Every load is idempotent: fact rows are
 * upserted on the primary key (the latest `updated_at` wins), dimensions replace the last snapshot, so sending a row
 * twice (a retry, a full refresh) changes nothing.
 */
import type { Column, ColumnType, Row, TableSpec } from './schema.js'

export interface TablePayload {
  spec: TableSpec
  rows: Row[]
}

export type Done = (table: string, rows: number) => Promise<void>

export type Loader = (tables: TablePayload[], done: Done) => Promise<void>

export interface Fetcher {
  (url: string, init: { method?: string; headers?: Record<string, string>; body?: string | Buffer }): Promise<{ status: number; text(): Promise<string> }>
}

/** A table name in the destination: the target's prefix and the schema's table name. */
export const targetName = (prefix: string, table: string): string => `${prefix}${table}`

export const nonKey = (spec: TableSpec): Column[] => spec.columns.filter((c) => !spec.key.includes(c.name))

export function typeFor(map: Record<ColumnType, string>, c: Column): string {
  return map[c.type]
}

/** Rows in pieces, so a payload is built a slice at a time and never as one string. */
export function* chunks<T>(rows: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < rows.length; i += size) yield rows.slice(i, i + size)
}

const ADDR = /^(?:127\.\d+\.\d+\.\d+|localhost|\[?::1\]?)$/

/** Whether a host is this computer (the only place TLS may be left off). */
export const isLoopback = (host: string): boolean => ADDR.test(host)

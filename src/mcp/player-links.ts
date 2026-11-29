/**
 * Player links in what FormRec hands out (MCP answers and the command line's JSON). Tools build links on the player
 * base, `<base>#/f/<id>`; this is the one place those links get their form: the base's query is dropped (so no run
 * token can ride along, whatever base a caller gave), and a link to a recording's player gets that recording's player
 * key (server/player-link.ts), which opens that player and nothing else. Other links on the base (#/demo/, #/edit/)
 * keep their route with no secret: a demo needs none, and the other views open only in the owner's own window.
 */
import { playerKey } from '../server/player-link.js'
import type { ToolReply } from './reply.js'

const RECORDING = /^#\/f\/([a-z0-9][a-z0-9-]{0,80})/

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Every link on `base` in `text`, as a link with no run token (and a player key for a recording's player). */
export async function keyLinksIn(text: string, base: string, dataDir: string): Promise<string> {
  if (!text.includes(base)) return text
  const origin = new URL(base).origin
  const found = new RegExp(`${escape(base)}(#[^\\s"'<>]*)?`, 'g')
  const out: string[] = []
  let last = 0
  for (const match of text.matchAll(found)) {
    const hash = match[1] ?? ''
    const id = RECORDING.exec(hash)?.[1]
    const key = id ? await playerKey(dataDir, id).catch(() => undefined) : undefined
    // No key (the data folder cannot hold the secret): the link keeps its route and no secret, and the answer still arrives.
    const keyed = key ? `${origin}/?player=${key}${hash}` : `${origin}/${hash}`
    out.push(text.slice(last, match.index), keyed)
    last = match.index + match[0].length
  }
  out.push(text.slice(last))
  return out.join('')
}

/** A JSON value with every string's links keyed (a new value; the one given is not changed). */
export async function keyLinks<T>(value: T, base: string | undefined, dataDir: string): Promise<T> {
  if (!base) return value
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === 'string') return keyLinksIn(v, base, dataDir)
    if (Array.isArray(v)) return Promise.all(v.map(walk))
    if (v && typeof v === 'object') {
      const entries = await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await walk(x)] as const))
      return Object.fromEntries(entries)
    }
    return v
  }
  return (await walk(value)) as T
}

/** A tool reply with its links keyed: the text blocks and the structured value, the same way. */
export async function keyReply(reply: ToolReply, base: () => Promise<string | undefined>, dataDir: string): Promise<ToolReply> {
  if (!JSON.stringify(reply).includes('#/')) return reply
  return keyLinks(reply, await base(), dataDir)
}

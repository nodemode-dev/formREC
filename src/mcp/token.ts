/**
 * The MCP token: the bearer token remote agents send to the Streamable HTTP endpoint (`formrec mcp --http`, and /mcp
 * inside `formrec serve`). It is its own secret, not the run's token: <data>/mcp/token, made on first use (0600 in a
 * 0700 folder) and replaced by `rotateMcpToken`, which makes every client holding the old one fail at once.
 */
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite } from '../store/library.js'

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/

export function mcpTokenFile(dataDir: string): string {
  return path.join(dataDir, 'mcp', 'token')
}

async function write(dataDir: string): Promise<string> {
  const dir = path.dirname(mcpTokenFile(dataDir))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const token = randomBytes(32).toString('base64url')
  await atomicWrite(mcpTokenFile(dataDir), `${token}\n`)
  return token
}

/** The MCP token, made on first use. */
export async function mcpToken(dataDir: string): Promise<string> {
  try {
    const existing = (await readFile(mcpTokenFile(dataDir), 'utf8')).trim()
    if (TOKEN.test(existing)) return existing
  } catch {
    // none yet: make one below
  }
  return write(dataDir)
}

/** A new MCP token; the old one stops working on the next request. */
export function rotateMcpToken(dataDir: string): Promise<string> {
  return write(dataDir)
}

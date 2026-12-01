import { createRequire } from 'node:module'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { sendFile, TYPES } from '../server/files.js'

const FILES: Record<string, [string, string, string]> = {
  'xterm.mjs': ['@xterm/xterm', 'lib/xterm.mjs', TYPES['.js']!],
  'xterm.css': ['@xterm/xterm', 'css/xterm.css', TYPES['.css']!],
  'addon-fit.mjs': ['@xterm/addon-fit', 'lib/addon-fit.mjs', TYPES['.js']!],
}

const folders = new Map<string, string | undefined>()

function folder(pkg: string): string | undefined {
  if (!folders.has(pkg)) {
    try {
      folders.set(pkg, path.dirname(createRequire(import.meta.url).resolve(`${pkg}/package.json`)))
    } catch {
      folders.set(pkg, undefined)
    }
  }
  return folders.get(pkg)
}

export async function serveVendor(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<void> {
  const known = parts.length === 2 ? FILES[parts[1]!] : undefined
  const root = known ? folder(known[0]) : undefined
  if (!known || !root) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'not found' }))
    return
  }
  return sendFile(req, res, path.join(root, known[1]), known[2])
}

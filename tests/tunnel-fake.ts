/**
 * A fake cloudflared for the tunnel tests: a Node script that prints cloudflared's documented log lines (the quick
 * tunnel's "Your quick Tunnel has been created!" box with the https://<name>.trycloudflare.com URL, the named tunnel's
 * "Registered tunnel connection"), records what it was started with, and stays alive until it is killed.
 *
 * Behaviour by environment variable (set on the test process; the child inherits it):
 *   FAKE_CF_DIR       where it keeps its counter and its run records (required)
 *   FAKE_CF_CRASH     how many of the first runs exit right after printing (1 = the first run crashes)
 *   FAKE_CF_IGNORE_TERM  1: ignores SIGTERM (so stop has to use SIGKILL)
 * Every run writes <dir>/run-<n>.json { argv, tunnelToken, pid }. A quick tunnel's name is "fake-<n>".
 */
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const dir = process.env.FAKE_CF_DIR
const argv = process.argv.slice(2)
if (argv[0] === '--version') { console.log('cloudflared version 2026.1.0 (built fake)'); process.exit(0) }
fs.mkdirSync(dir, { recursive: true })
const counter = path.join(dir, 'count')
const n = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0) + 1
fs.writeFileSync(counter, String(n))
fs.writeFileSync(path.join(dir, 'run-' + n + '.json'), JSON.stringify({ argv, tunnelToken: process.env.TUNNEL_TOKEN || null, pid: process.pid }))
const stamp = () => new Date().toISOString()
const log = (line) => process.stderr.write(stamp() + ' INF ' + line + '\\n')
if (process.env.FAKE_CF_IGNORE_TERM === '1') process.on('SIGTERM', () => {})
if (argv.includes('--url')) {
  log('Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out.')
  log('Requesting new quick Tunnel on trycloudflare.com... (see https://api.trycloudflare.com/tunnel)')
  log('+--------------------------------------------------------------------------------------------+')
  log('|  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |')
  log('|  https://fake-' + n + '.trycloudflare.com                                                         |')
  log('+--------------------------------------------------------------------------------------------+')
  log('Registered tunnel connection connIndex=0 connection=abc event=0 ip=198.41.200.1 location=ams01 protocol=quic')
} else {
  log('Starting tunnel tunnelID=00000000-0000-0000-0000-000000000000')
  log('Registered tunnel connection connIndex=0 connection=abc event=0 ip=198.41.200.1 location=ams01 protocol=quic')
}
if (Number(process.env.FAKE_CF_CRASH || 0) >= n) setTimeout(() => process.exit(1), 150)
else setInterval(() => {}, 1000)
`

/** Writes the fake as <dir>/cloudflared (the name findCloudflared looks for, an executable script). */
export async function writeFakeCloudflared(dir: string, name = 'cloudflared'): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, name)
  await writeFile(file, SCRIPT, { mode: 0o755 })
  await chmod(file, 0o755)
  return file
}

/** A fake of the custom-command providers: prints one line (given as argv after the port) and stays alive. */
export async function writeFakeCommand(dir: string, name: string, lines: string[]): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, name)
  await writeFile(file, `#!/usr/bin/env node\nfor (const l of ${JSON.stringify(lines)}) console.log(l.replace('{port}', process.argv[process.argv.length - 1]))\nsetInterval(() => {}, 1000)\n`, { mode: 0o755 })
  await chmod(file, 0o755)
  return file
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

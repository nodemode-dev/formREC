/**
 * The iOS app's shared Swift code (apps/ios/Shared, built by apps/ios/Package.swift) against a real FormRec (R1-12).
 * This starts the app's server on port 0 with the phone listener on, makes a real MP4 with ffmpeg that spans several
 * 1 MiB slices, and runs the package's XCTest class RealServerTests with `swift test --filter`: it pairs by code with
 * the computer's certificate fingerprint, exercises the chunk answers, has ChunkUploader send the file in slices and
 * PendingUploads finish a spool left behind; this test then checks what landed in the library.
 * It runs only where a Swift toolchain is installed (FORMREC_SWIFT, /opt/swift, or swift on the PATH) and ffmpeg is
 * present; everywhere else it is skipped with a message. On Linux URLSession gives a delegate no server trust, so the
 * pin is not enforced on the wire there: libcurl is made to trust exactly the computer's certificate file, and the
 * pin rule is tested directly (apps/ios/README.md). The app, the broadcast extension and the AVFoundation segment
 * writer need Xcode and a device and are not covered.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { PAGE_FILES } from '../src/features/phone/handler.js'
import { tempDir } from './helpers.js'

const TOKEN = 'a'.repeat(40)
const IOS = path.resolve(import.meta.dirname, '..', 'apps', 'ios')

function tool(cmd: string, args: string[]): boolean {
  try { execFileSync(cmd, args, { stdio: 'ignore' }); return true } catch { return false }
}

function findSwift(): string {
  const candidates = [process.env['FORMREC_SWIFT'], '/opt/swift/usr/bin/swift', 'swift'].filter((c): c is string => Boolean(c))
  return candidates.find((c) => tool(c, ['--version'])) ?? ''
}

const swift = findSwift()
const missing = !swift ? 'no Swift toolchain (set FORMREC_SWIFT, or install one under /opt/swift; see apps/ios/README.md)'
  : !tool('ffmpeg', ['-version']) ? 'no ffmpeg'
  : !tool('unshare', ['--map-root-user', '--mount', 'true']) ? 'no unshare with user and mount namespaces (the client needs the computer\'s certificate as its trust store)'
  : ''
if (missing) console.warn(`phone-ios-e2e skipped: ${missing}`)

let app: App
let api: string
let guest: URL
let dataDir: string
let mp4: string
let run: { code: number; log: string }
let scratch: string[] = []

const hostGet = async (p: string): Promise<any> => (await fetch(`${api}${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()

function runSwiftTest(env: Record<string, string>): Promise<{ code: number; log: string }> {
  const args = ['test', '--scratch-path', path.join(os.tmpdir(), 'formrec-ios-build'), '--filter', 'RealServerTests']
  // FORMREC_BUILD_WRAPPER: a command the build runs under (one that takes a lock on a shared build machine, say).
  const wrap = process.env.FORMREC_BUILD_WRAPPER
  const [inner, innerArgs] = wrap ? [wrap, [swift, ...args]] : [swift, args]
  // libcurl (URLSession on Linux) takes its trusted certificates from the system bundle and reads no environment
  // variable for it, so the run gets a private mount namespace in which that bundle is the computer's certificate:
  // nothing on the machine changes, and the client trusts exactly that certificate.
  const bundle = '/etc/ssl/certs/ca-certificates.crt'
  const [cmd, argv] = ['unshare', ['--map-root-user', '--mount', 'sh', '-c', `mount --bind "$FORMREC_E2E_CERT" ${bundle} && exec "$@"`, 'sh', inner!, ...innerArgs]]
  return new Promise((resolve) => {
    const child = spawn(cmd!, argv as string[], { cwd: IOS, env: { ...process.env, ...env } })
    let log = ''
    child.stdout.on('data', (d: Buffer) => { log += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { log += d.toString('utf8') })
    child.on('close', (code) => resolve({ code: code ?? -1, log }))
  })
}

beforeAll(async () => {
  if (missing) return
  dataDir = await tempDir()
  const media = await tempDir('formrec-ios-')
  const home = await tempDir('formrec-ios-home-')
  const webDir = await tempDir('formrec-web-')
  scratch = [dataDir, media, home, webDir]
  await mkdir(path.join(webDir, 'brand'))
  await mkdir(path.join(webDir, 'styles'))
  for (const file of Object.values(PAGE_FILES)) await writeFile(path.join(webDir, file), file.endsWith('.html') ? '<!doctype html><title>phone</title>' : 'x')
  await writeFile(path.join(webDir, 'styles', 'phone.css'), '.rv-phone{}')
  await writeFile(path.join(webDir, 'guest.html'), '<!doctype html>')
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html>')
  app = createApp({ dataDir, token: TOKEN, webDir, guestPort: 0, guestHost: '127.0.0.1', addresses: () => ['127.0.0.1'] })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  api = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const on = await (await fetch(`${api}/api/guests`, { method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{"enabled":true}' })).json() as { port: number }
  guest = new URL(`https://127.0.0.1:${on.port}`)
  // An MP4 with its moov box at the end, noise video so it spans several 1 MiB slices.
  mp4 = path.join(media, 'screen.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=640x360:r=25,geq=random(1)*255:128:128', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mp4])
  const cert = path.join(dataDir, 'tls', 'cert.pem')
  run = await runSwiftTest({
    FORMREC_E2E_API: api, FORMREC_E2E_TOKEN: TOKEN, FORMREC_E2E_HOST: guest.hostname, FORMREC_E2E_PORT: guest.port, FORMREC_E2E_MP4: mp4, FORMREC_E2E_CERT: cert,
    // The settings the tests write stay in a temp home.
    HOME: home, FORMREC_IOS_CONTAINER: path.join(home, 'group'),
  })
}, 1_500_000)
afterAll(async () => {
  app?.close()
  // The temp folders this file made (the compiled package stays in the build folder for the next run).
  await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe.skipIf(Boolean(missing))('the iOS shared Swift code against a real FormRec', () => {
  it('runs the Swift client and uploader tests to green, none skipped', () => {
    expect(run.code, run.log.slice(-4000)).toBe(0)
    const counts = /Executed (\d+) tests?, with (\d+) failures? \((\d+) unexpected\)/.exec(run.log)!
    expect(Number(counts[1])).toBeGreaterThanOrEqual(5)
    expect([counts[2], counts[3]]).toEqual(['0', '0'])
    expect(run.log).not.toMatch(/skipped/i)
  })

  it('leaves the uploaded MP4s in the library as native phone recordings', async () => {
    const list = (await hostGet('/api/recordings')) as { id: string; title: string; durationMs: number }[]
    expect(list.map((r) => r.title)).toEqual(expect.arrayContaining(['From the iPhone tests', 'Left behind']))
    for (const rec of list) {
      const sidecar = JSON.parse(await readFile(path.join(dataDir, 'recordings', rec.id, 'phone.json'), 'utf8'))
      expect(sidecar.source).toBe('native')
      expect(sidecar.name).toBe('Test iPhone')
      expect(rec.durationMs).toBeGreaterThan(2000)
      expect(rec.durationMs).toBeLessThan(6000)
    }
  })
})

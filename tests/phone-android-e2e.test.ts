/**
 * The Android app's Kotlin upload client and worker against a real FormRec (R1-13). This starts the app's server on
 * port 0 with the phone listener on, makes a real MP4 with ffmpeg that spans two of the app's 4 MiB slices, and runs
 * the app's Gradle unit test FormRecServerE2ETest (Robolectric), which pairs by code with the certificate pinned,
 * exercises the chunk answers, and has UploadWorker send the file; this test then checks what landed in the library.
 * It runs only where the Android SDK and a JDK are installed (ANDROID_HOME or /opt/android-sdk, apps/android README);
 * everywhere else it is skipped with a message. The MediaProjection capture itself is not covered: it needs a device.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createApp, type App } from '../src/app.js'
import { PAGE_FILES } from '../src/features/phone/handler.js'
import { tempDir } from './helpers.js'

const TOKEN = 'a'.repeat(40)
const ANDROID = path.resolve(import.meta.dirname, '..', 'apps', 'android')
const SDK = process.env['ANDROID_HOME'] || process.env['ANDROID_SDK_ROOT'] || (existsSync('/opt/android-sdk') ? '/opt/android-sdk' : '')

function tool(cmd: string, args: string[]): boolean {
  try { execFileSync(cmd, args, { stdio: 'ignore' }); return true } catch { return false }
}

/** The major version of the JDK at `home` (or the one on the PATH), from `java -version`; 0 when there is none. */
function javaMajor(home: string | undefined): number {
  const r = spawnSync(home ? path.join(home, 'bin', 'java') : 'java', ['-version'], { encoding: 'utf8' })
  const m = /version "(\d+)(?:\.(\d+))?/.exec(`${r.stderr ?? ''}${r.stdout ?? ''}`)
  if (r.status !== 0 || !m) return 0
  return m[1] === '1' ? Number(m[2]) : Number(m[1])
}

// apps/android's Gradle wrapper (8.10) runs on Java 17 to 23 (the Android Gradle Plugin needs 17). A machine whose
// default JDK is newer often has a supported one beside it (CI runners name them JAVA_HOME_<major>_<arch>).
const JDK = [process.env['JAVA_HOME'], ...['21', '17'].flatMap((v) => [process.env[`JAVA_HOME_${v}_X64`], process.env[`JAVA_HOME_${v}_ARM64`]]), undefined]
  .filter((home, i, all) => home !== '' && all.indexOf(home) === i)
  .map((home) => ({ home, major: javaMajor(home) }))
const jdk = JDK.find((j) => j.major >= 17 && j.major <= 23)

const missing = !SDK || !existsSync(path.join(SDK, 'platforms')) ? 'no Android SDK (set ANDROID_HOME; see apps/android/README.md)'
  : !JDK.some((j) => j.major > 0) ? 'no JDK on the PATH'
  : !jdk ? `no JDK that Gradle 8.10 runs on (17 to 23; found Java ${JDK.map((j) => j.major).filter(Boolean).join(', ')})`
  : !tool('ffmpeg', ['-version']) ? 'no ffmpeg'
  : ''
if (missing) console.warn(`phone-android-e2e skipped: ${missing}`)

let app: App
let api: string
let guest: URL
let dataDir: string
let mp4: string
let gradle: { code: number; log: string }

const hostGet = async (p: string): Promise<any> => (await fetch(`${api}${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()

function runGradle(env: Record<string, string>): Promise<{ code: number; log: string }> {
  const args = ['--no-daemon', '-Dorg.gradle.jvmargs=-Xmx1536m', 'cleanTestDebugUnitTest', ':app:testDebugUnitTest', '--tests', 'ai.nodemode.formrec.FormRecServerE2ETest']
  // FORMREC_BUILD_WRAPPER: a command the build runs under (one that takes a lock on a shared build machine, say).
  const wrap = process.env.FORMREC_BUILD_WRAPPER
  const [cmd, argv] = wrap ? [wrap, ['./gradlew', ...args]] : ['./gradlew', args]
  return new Promise((resolve) => {
    const java = jdk?.home ? { JAVA_HOME: jdk.home } : {}
    const child = spawn(cmd!, argv as string[], { cwd: ANDROID, env: { ...process.env, ANDROID_HOME: SDK, ...java, ...env } })
    let log = ''
    child.stdout.on('data', (d: Buffer) => { log += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { log += d.toString('utf8') })
    child.on('close', (code) => resolve({ code: code ?? -1, log }))
  })
}

beforeAll(async () => {
  if (missing) return
  dataDir = await tempDir()
  const media = await tempDir('formrec-android-')
  const webDir = await tempDir('formrec-web-')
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
  // A whole MP4 with its moov box at the end, as MediaRecorder writes it: noise video so it spans two 4 MiB slices.
  mp4 = path.join(media, 'screen.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=640x360:r=25,geq=random(1)*255:128:128', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mp4])
  gradle = await runGradle({
    FORMREC_E2E_API: api, FORMREC_E2E_TOKEN: TOKEN, FORMREC_E2E_HOST: guest.hostname, FORMREC_E2E_PORT: guest.port, FORMREC_E2E_MP4: mp4,
  })
}, 1_500_000)
afterAll(() => app?.close())

describe.skipIf(Boolean(missing))('the Android app against a real FormRec', () => {
  it('runs the Kotlin client and worker tests to green, none skipped', () => {
    expect(gradle.code, gradle.log.slice(-4000)).toBe(0)
    const results = path.join(ANDROID, 'app', 'build', 'test-results', 'testDebugUnitTest')
    const xml = readFileSync(path.join(results, readdirSync(results).find((f) => f.includes('FormRecServerE2ETest'))!), 'utf8')
    const counts = /tests="(\d+)" skipped="(\d+)" failures="(\d+)" errors="(\d+)"/.exec(xml)!
    expect(Number(counts[1])).toBeGreaterThanOrEqual(10)
    expect([counts[2], counts[3], counts[4]]).toEqual(['0', '0', '0'])
  })

  it('leaves the uploaded MP4s in the library as native phone recordings, the file intact', async () => {
    const list = (await hostGet('/api/recordings')) as { id: string; title: string; durationMs: number }[]
    expect(list.length).toBeGreaterThanOrEqual(5)
    for (const rec of list) {
      const sidecar = JSON.parse(await readFile(path.join(dataDir, 'recordings', rec.id, 'phone.json'), 'utf8'))
      expect(sidecar.source).toBe('native')
      expect(rec.durationMs).toBeGreaterThan(2000)
      expect(rec.durationMs).toBeLessThan(6000)
    }
    expect(list.map((r) => r.title)).toEqual(expect.arrayContaining(['Worker upload', 'Retried', 'Resumed', 'Forgotten']))
    // Every finished upload was cleaned up except the ones the tests left open on purpose; none holds a recording twice.
    const natives = await readdir(path.join(dataDir, 'phone', 'native'))
    expect(natives.length).toBeGreaterThanOrEqual(list.length)
  })
})

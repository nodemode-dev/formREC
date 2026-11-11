/**
 * Finding cloudflared, and fetching it when the person clicks "Download cloudflared". It is looked for on PATH, then in
 * <data>/bin. The download takes the matching asset of cloudflared's latest GitHub release over HTTPS (the asset names
 * are the ones Cloudflare's Downloads page links: cloudflared-linux-amd64, cloudflared-darwin-arm64.tgz,
 * cloudflared-windows-amd64.exe and so on), checks the SHA-256 the release API gives for it when it gives one, puts it
 * in <data>/bin (0700) and runs `cloudflared --version` before keeping it.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, chmod, constants, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const RELEASE_API = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest'
const MAX_BYTES = 200 * 1024 * 1024

export const binDir = (dataDir: string): string => path.join(dataDir, 'bin')
const exe = (platform: NodeJS.Platform): string => (platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')

async function runnable(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    await access(file, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

export interface Where {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

/** cloudflared on PATH, else in <data>/bin; undefined when neither has it. */
export async function findCloudflared(dataDir: string, where: Where = {}): Promise<string | undefined> {
  const platform = where.platform ?? process.platform
  const env = where.env ?? process.env
  const dirs = (env['PATH'] ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of [...dirs, binDir(dataDir)]) {
    const file = path.join(dir, exe(platform))
    if (await runnable(file, platform)) return file
  }
  return undefined
}

/** `cloudflared --version`: the version text, or undefined when it does not run. */
export async function version(file: string): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await run(file, ['--version'], { timeout: 10_000, windowsHide: true })
    const text = `${stdout}${stderr}`.trim().split('\n')[0] ?? ''
    return /cloudflared/i.test(text) ? text.slice(0, 200) : undefined
  } catch {
    return undefined
  }
}

/** The release asset for a platform and CPU, or undefined when Cloudflare ships none. */
export function assetName(platform: NodeJS.Platform, arch: string): string | undefined {
  if (platform === 'linux') return ({ x64: 'cloudflared-linux-amd64', arm64: 'cloudflared-linux-arm64', arm: 'cloudflared-linux-arm', ia32: 'cloudflared-linux-386' } as Record<string, string>)[arch]
  if (platform === 'darwin') return ({ arm64: 'cloudflared-darwin-arm64.tgz', x64: 'cloudflared-darwin-amd64.tgz' } as Record<string, string>)[arch]
  if (platform === 'win32') return ({ x64: 'cloudflared-windows-amd64.exe', ia32: 'cloudflared-windows-386.exe' } as Record<string, string>)[arch]
  return undefined
}

interface Release {
  tag_name?: string
  assets?: { name: string; browser_download_url: string; size?: number; digest?: string }[]
}

export interface DownloadOptions extends Where {
  arch?: string
  fetch?: typeof fetch
}

async function body(res: Response): Promise<Buffer> {
  if (!res.ok) throw new Error(`the download failed with HTTP ${res.status}`)
  const length = Number(res.headers.get('content-length') ?? 0)
  if (length > MAX_BYTES) throw new Error('the download is larger than expected')
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length > MAX_BYTES) throw new Error('the download is larger than expected')
  return bytes
}

/** Fetches cloudflared into <data>/bin; returns its path and version. Call only after the person asked for it. */
export async function downloadCloudflared(dataDir: string, o: DownloadOptions = {}): Promise<{ path: string; version: string; release?: string }> {
  const platform = o.platform ?? process.platform
  const arch = o.arch ?? process.arch
  const doFetch = o.fetch ?? fetch
  const want = assetName(platform, arch)
  if (!want) throw new Error(`Cloudflare ships no cloudflared for ${platform} ${arch}; install it yourself (see the steps shown)`)
  const info = (await (await doFetch(RELEASE_API, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'formrec' } })).json()) as Release
  const asset = info.assets?.find((a) => a.name === want)
  if (!asset || !/^https:\/\//.test(asset.browser_download_url)) throw new Error(`the latest cloudflared release has no ${want}`)
  const bytes = await body(await doFetch(asset.browser_download_url, { headers: { 'User-Agent': 'formrec' } }))
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? '')?.[1]
  if (digest && createHash('sha256').update(bytes).digest('hex') !== digest.toLowerCase()) throw new Error('the download does not match the checksum GitHub lists for it; nothing was installed')
  const dir = binDir(dataDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const work = await mkdtemp(path.join(os.tmpdir(), 'formrec-cloudflared-'))
  try {
    const staged = path.join(work, exe(platform))
    if (want.endsWith('.tgz')) {
      const archive = path.join(work, want)
      await writeFile(archive, bytes, { mode: 0o600 })
      await run('tar', ['-xzf', archive, '-C', work], { timeout: 60_000 })
    } else {
      await writeFile(staged, bytes, { mode: 0o700 })
    }
    if (!(await readdir(work)).includes(exe(platform))) throw new Error('the download did not contain cloudflared')
    await chmod(staged, 0o700)
    const final = path.join(dir, exe(platform))
    const temp = path.join(dir, `new-${exe(platform)}`)
    await writeFile(temp, await readFile(staged), { mode: 0o700 })
    await chmod(temp, 0o700)
    const v = await version(temp)
    if (!v) {
      await rm(temp, { force: true })
      throw new Error('the downloaded cloudflared does not run on this computer')
    }
    await rename(temp, final)
    return { path: final, version: v, release: info.tag_name }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

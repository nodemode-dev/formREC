/**
 * The tunnel's providers: the URL each one's output carries (cloudflared's documented quick tunnel box, Tailscale
 * Funnel's and ngrok's), the command line each runs, finding cloudflared on PATH and in <data>/bin, and downloading it
 * (the release API and asset shapes GitHub and Cloudflare document, checksum refused when wrong, `--version` checked).
 */
import { describe, expect, it } from 'vitest'
import { chmod, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { assetName, downloadCloudflared, findCloudflared, RELEASE_API } from '../src/features/tunnel/binary.js'
import { customArgv, installHelp, planFor, PRESETS, publicOrigin, SettingsSchema, splitCommand, urlFromLine, type Settings } from '../src/features/tunnel/model.js'
import { createHash } from 'node:crypto'
import { tempDir } from './helpers.js'
import { writeFakeCloudflared } from './tunnel-fake.js'

const settings = (patch: Record<string, unknown>): Settings => SettingsSchema.parse(patch)

describe('tunnel URL parsing', () => {
  it('quick: the URL cloudflared prints in its created box, never the api host in its other lines', () => {
    const s = settings({ provider: 'quick' })
    const lines = [
      '2026-11-10T08:00:00Z INF Requesting new quick Tunnel on trycloudflare.com... (see https://api.trycloudflare.com/tunnel)',
      '2026-11-10T08:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
      '2026-11-10T08:00:01Z INF |  https://rapid-lemon-demo-1234.trycloudflare.com                                           |',
    ]
    expect(lines.map((l) => urlFromLine(s, l))).toEqual([undefined, undefined, 'https://rapid-lemon-demo-1234.trycloudflare.com'])
    expect(urlFromLine(s, 'see https://evil.example.com/x.trycloudflare.com.evil.io')).toBeUndefined()
  })

  it('named: the host name is the person\'s, never read from output', () => {
    const s = settings({ provider: 'named', named: { hostname: 'Videos.Example.com' } })
    expect(s.named.hostname).toBe('videos.example.com')
    expect(urlFromLine(s, 'INF https://something.trycloudflare.com')).toBeUndefined()
    expect(() => settings({ provider: 'named', named: { hostname: 'not a host' } })).toThrow()
  })

  it('custom: the Tailscale Funnel and ngrok presets find their URL and skip vendor pages', () => {
    const [tailscale, ngrok] = PRESETS
    const ts = settings({ provider: 'custom', custom: { preset: 'tailscale', command: tailscale!.command, pattern: tailscale!.pattern } })
    expect(urlFromLine(ts, 'Available on the internet:')).toBeUndefined()
    expect(urlFromLine(ts, 'https://my-laptop.tail1234.ts.net/')).toBe('https://my-laptop.tail1234.ts.net')
    expect(urlFromLine(ts, '|-- / proxy http://127.0.0.1:8776')).toBeUndefined()
    const ng = settings({ provider: 'custom', custom: { preset: 'ngrok', command: ngrok!.command, pattern: ngrok!.pattern } })
    expect(urlFromLine(ng, 't=2026-11-10T08:00:00+0000 lvl=info msg="started tunnel" obj=tunnels name=command_line addr=http://localhost:8776 url=https://ab12-203-0-113-9.ngrok-free.app')).toBe('https://ab12-203-0-113-9.ngrok-free.app')
    expect(urlFromLine(ng, 'ERR_NGROK_4018 visit https://dashboard.ngrok.com/get-started/your-authtoken')).toBeUndefined()
  })

  it('custom: a capture group wins, only public https hosts count, a bad pattern is refused', () => {
    const s = settings({ provider: 'custom', custom: { preset: 'other', command: 'my-tunnel {port}', pattern: 'public url is (https://\\S+)' } })
    expect(urlFromLine(s, 'public url is https://a.example.org')).toBe('https://a.example.org')
    expect(urlFromLine(s, 'public url is http://a.example.org')).toBeUndefined()
    expect(urlFromLine(s, 'public url is https://127.0.0.1:9')).toBeUndefined()
    expect(urlFromLine(s, 'public url is https://localhost')).toBeUndefined()
    expect(publicOrigin('https://user@a.example.org/x?y')).toBe('https://a.example.org')
    expect(() => planFor(settings({ provider: 'custom', custom: { preset: 'other', command: 'x {port}', pattern: '(' } }), { port: 1 })).toThrow(/regular expression/)
  })
})

describe('tunnel command lines', () => {
  it('quick: cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>', () => {
    const p = planFor(settings({ provider: 'quick' }), { cloudflared: '/bin/cloudflared', port: 8776 })
    expect(p).toEqual({ command: '/bin/cloudflared', args: ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8776'], env: {} })
  })

  it('named: run with the token in TUNNEL_TOKEN (the documented equivalent of --token), not in the arguments', () => {
    const s = settings({ provider: 'named', named: { hostname: 'videos.example.com' } })
    const p = planFor(s, { cloudflared: '/bin/cloudflared', port: 8776, token: 'eyJhIjoiYWJjIn0'.padEnd(30, 'x') })
    expect(p.args).toEqual(['tunnel', '--no-autoupdate', 'run'])
    expect(p.env['TUNNEL_TOKEN']).toMatch(/^eyJ/)
    expect(p.url).toBe('https://videos.example.com')
    expect(() => planFor(s, { cloudflared: '/bin/cloudflared', port: 1 })).toThrow(/token/)
    expect(() => planFor(settings({ provider: 'named' }), { cloudflared: '/bin/cloudflared', port: 1, token: 'x'.repeat(30) })).toThrow(/host name/)
    expect(() => planFor(s, { port: 1, token: 'x'.repeat(30) })).toThrow(/not installed/)
  })

  it('custom: the presets and {port}, split without a shell', () => {
    expect(customArgv(PRESETS[0]!.command, 8776)).toEqual(['tailscale', 'funnel', '8776'])
    expect(customArgv(PRESETS[1]!.command, 8776)).toEqual(['ngrok', 'http', '8776', '--log', 'stdout'])
    expect(splitCommand('my-tool --name "a b" \'c d\' e;f')).toEqual(['my-tool', '--name', 'a b', 'c d', 'e;f'])
    expect(customArgv('x $(id) {port}', 5)).toEqual(['x', '$(id)', '5'])
    expect(() => splitCommand('x "open')).toThrow(/quote/)
    expect(() => customArgv('  ', 1)).toThrow()
  })

  it('install help per OS names the documented commands', () => {
    expect(installHelp('darwin').steps[0]).toBe('brew install cloudflared')
    expect(installHelp('win32').steps[0]).toBe('winget install --id Cloudflare.cloudflared')
    expect(installHelp('linux').steps.join(' ')).toContain('github.com/cloudflare/cloudflared/releases')
  })
})

describe('finding and downloading cloudflared', () => {
  it('looks on PATH first, then in <data>/bin', async () => {
    const data = await tempDir('formrec-tunnel-bin-')
    const elsewhere = await tempDir('formrec-tunnel-path-')
    expect(await findCloudflared(data, { env: { PATH: elsewhere } })).toBeUndefined()
    const inData = await writeFakeCloudflared(path.join(data, 'bin'))
    expect(await findCloudflared(data, { env: { PATH: elsewhere } })).toBe(inData)
    const onPath = await writeFakeCloudflared(elsewhere)
    expect(await findCloudflared(data, { env: { PATH: elsewhere } })).toBe(onPath)
  })

  it('picks the release asset Cloudflare lists for each platform', () => {
    expect(assetName('linux', 'x64')).toBe('cloudflared-linux-amd64')
    expect(assetName('linux', 'arm64')).toBe('cloudflared-linux-arm64')
    expect(assetName('darwin', 'arm64')).toBe('cloudflared-darwin-arm64.tgz')
    expect(assetName('darwin', 'x64')).toBe('cloudflared-darwin-amd64.tgz')
    expect(assetName('win32', 'x64')).toBe('cloudflared-windows-amd64.exe')
    expect(assetName('freebsd', 'x64')).toBeUndefined()
  })

  async function binary(): Promise<Buffer> {
    return readFile(await writeFakeCloudflared(await tempDir('formrec-tunnel-asset-'), 'asset'))
  }

  function releaseFetch(asset: Buffer, digest: string | undefined, seen: string[]): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(String(url))
      if (String(url) === RELEASE_API) {
        expect((init?.headers as Record<string, string>)['Accept']).toBe('application/vnd.github+json')
        return Response.json({
          tag_name: '2026.1.0',
          assets: [
            { name: 'cloudflared-linux-arm64', browser_download_url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.1.0/cloudflared-linux-arm64' },
            { name: 'cloudflared-linux-amd64', browser_download_url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.1.0/cloudflared-linux-amd64', ...(digest ? { digest: `sha256:${digest}` } : {}) },
          ],
        })
      }
      return new Response(new Uint8Array(asset))
    }) as typeof fetch
  }

  it('fetches the matching asset over HTTPS into <data>/bin (0700), checks the checksum, runs --version', async () => {
    const data = await tempDir('formrec-tunnel-dl-')
    const asset = await binary()
    const seen: string[] = []
    const got = await downloadCloudflared(data, { platform: 'linux', arch: 'x64', fetch: releaseFetch(asset, createHash('sha256').update(asset).digest('hex'), seen) })
    expect(seen).toEqual([RELEASE_API, 'https://github.com/cloudflare/cloudflared/releases/download/2026.1.0/cloudflared-linux-amd64'])
    expect(got.path).toBe(path.join(data, 'bin', 'cloudflared'))
    expect(got.version).toMatch(/cloudflared version/)
    expect(((await stat(path.join(data, 'bin'))).mode & 0o777).toString(8)).toBe('700')
    expect(((await stat(got.path)).mode & 0o777).toString(8)).toBe('700')
    expect(await findCloudflared(data, { env: { PATH: '' } })).toBe(got.path)
  })

  it('refuses a download that does not match its checksum, or does not run, and installs nothing', async () => {
    const data = await tempDir('formrec-tunnel-dl-')
    const asset = await binary()
    await expect(downloadCloudflared(data, { platform: 'linux', arch: 'x64', fetch: releaseFetch(asset, '0'.repeat(64), []) })).rejects.toThrow(/checksum/)
    await expect(downloadCloudflared(data, { platform: 'linux', arch: 'x64', fetch: releaseFetch(Buffer.from('not a program'), undefined, []) })).rejects.toThrow(/does not run/)
    expect(await findCloudflared(data, { env: { PATH: '' } })).toBeUndefined()
    await expect(downloadCloudflared(data, { platform: 'sunos', arch: 'x64', fetch: releaseFetch(asset, undefined, []) })).rejects.toThrow(/ships no cloudflared/)
    await chmod(data, 0o700)
  })
})

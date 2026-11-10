/**
 * The browser extension's manifest (valid Manifest V3, every permission minimal and justified), its pure link
 * helpers (lib/links.js, shared by the content scripts and the popup), and the packing script.
 */
import { describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { tempDir } from './helpers.js'

const EXT = path.resolve(import.meta.dirname, '..', 'extension')
const manifest = JSON.parse(await readFile(path.join(EXT, 'manifest.json'), 'utf8'))
await import('../extension/lib/links.js')
const L = (globalThis as any).FormRecLinks

/** Why each permission is there. A permission without a reason here fails the test. */
const JUSTIFIED: Record<string, string> = {
  storage: 'keeps the pairing (port and extension token), preferences and the last link',
  activeTab: 'the popup and the Quick Record command invoke the extension on the tab to record it',
  tabCapture: 'records the current tab (R1-08)',
  offscreen: 'a service worker has no MediaRecorder: the tab is recorded in an offscreen document',
  scripting: 'injects the camera bubble into the tab being recorded, and with Bug report on, the console and request hook (no debugger permission)',
}

describe('extension manifest', () => {
  it('is Manifest V3 with the fields Chrome, Edge and Firefox need', () => {
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.name).toBe('FormRec')
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(manifest.background.service_worker).toBe('background.js')
    expect(manifest.background.type).toBe('module')
    expect(manifest.browser_specific_settings.gecko.id).toMatch(/@/)
    expect(manifest.action.default_popup).toBe('popup.html')
    expect(manifest.commands['quick-record'].suggested_key.default).toBe('Alt+Shift+Q')
  })

  it('binds its commands to keys no studio or desktop shortcut uses (item 21)', async () => {
    const { SHORTCUTS } = await import('../web/src/studio-logic.js')
    const { DEFAULT_SHORTCUTS } = await import('../src/features/desktop/schema.js')
    const taken = new Set([...SHORTCUTS.map((s) => s.shortcut), ...Object.values(DEFAULT_SHORTCUTS)].map((k) => k.toLowerCase()))
    for (const command of Object.values(manifest.commands) as { suggested_key: { default: string } }[]) {
      expect(taken.has(command.suggested_key.default.toLowerCase()), command.suggested_key.default).toBe(false)
    }
  })

  it('asks for minimal, justified permissions only', () => {
    for (const p of manifest.permissions) expect(JUSTIFIED[p], `permission ${p} has no justification`).toBeTruthy()
    for (const banned of ['tabs', 'history', 'cookies', 'webRequest', 'downloads', 'clipboardRead', 'desktopCapture', '<all_urls>']) {
      expect(manifest.permissions).not.toContain(banned)
    }
    // The only hosts it may fetch from: FormRec on this computer.
    expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*', 'http://localhost/*'])
    expect(manifest.content_security_policy.extension_pages).toContain("script-src 'self'")
  })

  it('runs content scripts on the listed sites only, over https', () => {
    const matches: string[] = manifest.content_scripts.flatMap((c: any) => c.matches)
    expect(matches.every((m) => m.startsWith('https://'))).toBe(true)
    for (const host of ['mail.google.com', 'github.com', 'gitlab.com', 'atlassian.net', 'linear.app', 'app.hubspot.com', 'zendesk.com']) {
      expect(matches.some((m) => m.includes(host))).toBe(true)
    }
    expect(manifest.content_scripts[0].js).toEqual(['lib/links.js', 'content/sites.js'])
  })

  it('names files that exist, including every icon size', async () => {
    const named = [
      manifest.background.service_worker, manifest.action.default_popup,
      ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon),
      ...manifest.content_scripts.flatMap((c: any) => c.js),
      ...manifest.web_accessible_resources.flatMap((w: any) => w.resources),
      'offscreen.html', 'recorder.html', 'content/bubble.js',
    ] as string[]
    for (const file of named) expect(existsSync(path.join(EXT, file)), file).toBe(true)
    expect(Object.keys(manifest.icons)).toEqual(['16', '32', '48', '128'])
    for (const size of [16, 32, 48, 128]) {
      const png = await readFile(path.join(EXT, 'icons', `icon-${size}.png`))
      expect(png.readUInt32BE(16)).toBe(size)
      expect(png.readUInt32BE(20)).toBe(size)
    }
  })

  it('has no emoji, no innerHTML and no remote code', async () => {
    const all: string[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) await walk(p)
        else if (/\.(js|html|css|json)$/.test(e.name)) all.push(p)
      }
    }
    await walk(EXT)
    for (const file of all) {
      const text = await readFile(file, 'utf8')
      expect(/\p{Extended_Pictographic}/u.test(text), file).toBe(false)
      expect(text.includes('innerHTML'), file).toBe(false)
      expect(/<script[^>]+src="https?:/.test(text), file).toBe(false)
      expect(/\beval\(|new Function\(/.test(text), file).toBe(false)
    }
  })
})

describe('extension link helpers', () => {
  it('reads pairing codes', () => {
    expect(L.parsePairing('51234-ABCD-EFGH')).toEqual({ port: 51234, code: 'ABCDEFGH' })
    expect(L.parsePairing(' 51234-abcd-efgh ')).toEqual({ port: 51234, code: 'ABCDEFGH' })
    expect(L.parsePairing('ABCD-EFGH')).toBeNull()
    expect(L.parsePairing('99999-ABCD-EFGH')).toBeNull()
    expect(L.parsePairing('5123-ABCD-EFG1')).toBeNull()
  })

  it('knows a FormRec link when it sees one', () => {
    expect(L.formrecLink('http://127.0.0.1:51234/#/f/2026-11-10-demo-ab12', [])).toEqual({ kind: 'local', id: '2026-11-10-demo-ab12', port: 51234 })
    expect(L.formrecLink('http://localhost:8080/#/f/x1', [])).toEqual({ kind: 'local', id: 'x1', port: 8080 })
    expect(L.formrecLink('https://127.0.0.1:51234/#/f/x1', [])).toBeNull()
    expect(L.formrecLink('http://127.0.0.1:51234/#/library', [])).toBeNull()
    expect(L.formrecLink('http://127.0.0.1:51234/other#/f/x1', [])).toBeNull()
    expect(L.formrecLink('http://evil.example/#/f/x1', [])).toBeNull()
    expect(L.formrecLink('javascript:alert(1)//#/f/x', [])).toBeNull()
    expect(L.formrecLink('http://user:pw@127.0.0.1:1/#/f/x', [])).toBeNull()
    const origins = ['https://192.168.1.20:8790']
    expect(L.formrecLink('https://192.168.1.20:8790/s/Ab3dEf9h', origins)).toEqual({ kind: 'share', url: 'https://192.168.1.20:8790/s/Ab3dEf9h' })
    expect(L.formrecLink('https://192.168.1.20:8790/s/Ab3dEf9h', [])).toBeNull()
    expect(L.formrecLink('https://192.168.1.20:8790/api/token', origins)).toBeNull()
  })

  it('finds links in text, once each, without trailing punctuation', () => {
    const text = 'See http://127.0.0.1:5000/#/f/abc-1. Also (http://127.0.0.1:5000/#/f/abc-1) and https://github.com/x, http://localhost:5000/#/f/zz!'
    expect(L.findFormrecLinks(text, []).map((f: any) => f.href)).toEqual(['http://127.0.0.1:5000/#/f/abc-1', 'http://localhost:5000/#/f/zz'])
    expect(L.findFormrecLinks('', [])).toEqual([])
  })

  it('knows the sites and what to insert', () => {
    expect(L.siteOf('mail.google.com')).toBe('gmail')
    expect(L.siteOf('github.com')).toBe('github')
    expect(L.siteOf('acme.atlassian.net')).toBe('jira')
    expect(L.siteOf('linear.app')).toBe('linear')
    expect(L.siteOf('app.hubspot.com')).toBe('hubspot')
    expect(L.siteOf('acme.zendesk.com')).toBe('zendesk')
    expect(L.siteOf('gitlab.com')).toBe('gitlab')
    expect(L.siteOf('github.com.evil.example')).toBeNull()
    expect(L.composeSelectors('github').length).toBeGreaterThan(0)
    expect(L.insertionFor('github', 'Bug [repro]', 'http://127.0.0.1:1/#/f/a')).toBe('[Bug repro](http://127.0.0.1:1/#/f/a)')
    expect(L.insertionFor('gmail', 'Hello', 'http://127.0.0.1:1/#/f/a')).toBe('Hello: http://127.0.0.1:1/#/f/a')
    expect(L.insertionFor('gmail', 'Hello', 'javascript:alert(1)')).toBe('')
  })
})

describe('extension packing', () => {
  it('zips exactly the shipped files, readable back', async () => {
    const { pack } = await import('../scripts/extension-pack.mjs' as string)
    const out = path.join(await tempDir(), 'ext.zip')
    const result = await pack(out)
    expect(result.files).toBeGreaterThan(15)
    const zip = await readFile(out)
    // Walk the local headers and inflate manifest.json back.
    let at = 0
    const names: string[] = []
    let manifestBack: any
    while (zip.readUInt32LE(at) === 0x04034b50) {
      const size = zip.readUInt32LE(at + 18)
      const nameLen = zip.readUInt16LE(at + 26)
      const name = zip.subarray(at + 30, at + 30 + nameLen).toString('utf8')
      const data = zip.subarray(at + 30 + nameLen, at + 30 + nameLen + size)
      names.push(name)
      if (name === 'manifest.json') manifestBack = JSON.parse(inflateRawSync(data).toString('utf8'))
      at += 30 + nameLen + size
    }
    expect(names).toContain('background.js')
    expect(names).toContain('icons/icon-128.png')
    expect(names.every((n) => !n.startsWith('.') && !n.includes('..'))).toBe(true)
    expect(manifestBack.name).toBe('FormRec')
  })
})

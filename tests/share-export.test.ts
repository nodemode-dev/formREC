import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { crc32, decrypt, deriveKey, exportPage } from '../src/features/share/export.js'
import { defaultSettings, parseTime, timeParam } from '../src/features/share/model.js'
import { ctasFrom, ctaVisible, GIF, MP4, parseVtt, POSTER } from '../src/features/share/content.js'
import { hasFfmpeg, makeGif, makeMp4, makePoster } from '../src/features/share/media.js'
import { ffmpegPath } from '../src/studio/remux.js'
import { draftShare, saveShare, readSettings, writeSettings } from '../src/features/share/store.js'
import { exportTool, shareSettingsTool, shareTool, sharesTool, stopTool } from '../src/features/share/mcp.js'
import { runtimeFor } from '../src/features/share/runtime.js'
import { esc, jsonScript } from '../src/features/share/page.js'
import { embedCode, mergeSettings } from '../src/features/share/routes.js'
import { ctaOn, embedCommand, reminderIcs, requestUploadUrl } from '../web/src/share-view.js'
import { keyAction, nextSpeed } from '../web/src/player-keys.js'
import { embedHtml, emailHtml, linkAt, parseList, SOCIAL_BUTTONS } from '../web/src/features/share.js'
import { tempDir } from './helpers.js'

const WEB = path.resolve('dist/web')
const VIDEO = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('the picture '.repeat(200))])

async function library(): Promise<Library> {
  const lib = new Library(await tempDir('formrec-share-x-'))
  await lib.prepare('tour')
  await writeFile(path.join(lib.folder('tour'), 'video.webm'), VIDEO)
  await writeFile(path.join(lib.folder('tour'), 'engage.json'), JSON.stringify({ ctas: [{ label: 'Book a call', url: 'https://example.com/book' }, { label: 'Bad', url: 'javascript:alert(1)' }] }))
  await lib.save({
    formrec: 1, id: 'tour', title: 'Secret plans', summary: 'What we will build', source: 'agent', createdAt: '2026-11-01T10:00:00.000Z', mode: 'walkthrough', video: 'video.webm', durationMs: 12_000,
    chapters: [{ stepId: 'a', title: 'Intro', say: 'Welcome to the secret plans', startMs: 0, endMs: 12_000, code: [] }],
  })
  return lib
}

describe('static share page', () => {
  it('exports a page with the media, captions, chapters and transcript, and a zip', async () => {
    const lib = await library()
    const settings = { ...defaultSettings(), hostedAt: 'https://videos.example.com/' }
    await writeSettings(lib.dataDir, settings)
    const share = await saveShare(lib, 'tour', { speed: 1.2 }, 'person')
    const r = await exportPage(lib, WEB, (await lib.get('tour'))!, share, await readSettings(lib.dataDir))
    expect(r.encrypted).toBe(false)
    expect(r.files).toEqual(expect.arrayContaining(['index.html', 'data.json', 'media/video.webm', 'media/captions.vtt', 'media/chapters.vtt', 's/share-view.js', 's/dom.js', 's/player-controls.js', 's/player-keys.js', 's/view-kit.js', 's/player-bar.css', 's/app.css', 's/share.css', 'CNAME']))
    expect(r.hostedUrl).toBe('https://videos.example.com/tour/')
    const html = await readFile(path.join(r.folder, 'index.html'), 'utf8')
    expect(html).toContain('<meta property="og:url" content="https://videos.example.com/tour/">')
    expect(html).toContain('Welcome to the secret plans')
    expect(html).toContain('href="https://example.com/book"')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('src="media/video.webm"')
    expect(await readFile(path.join(r.folder, 'CNAME'), 'utf8')).toBe('videos.example.com\n')
    const list = execFileSync('unzip', ['-l', r.zip], { encoding: 'utf8' })
    expect(list).toContain('media/video.webm')
    execFileSync('unzip', ['-tq', r.zip])
  })

  it('a password export decrypts with the right password and refuses a wrong one', async () => {
    const lib = await library()
    const share = await saveShare(lib, 'tour', {}, 'person')
    const r = await exportPage(lib, WEB, (await lib.get('tour'))!, share, defaultSettings(), { password: 'correct horse' })
    expect(r.encrypted).toBe(true)
    expect(r.files).toEqual(expect.arrayContaining(['data.enc', 'media/video.enc', 'media/captions.enc']))
    expect(r.files).not.toContain('media/video.webm')
    expect(r.files).not.toContain('data.json')
    const html = await readFile(path.join(r.folder, 'index.html'), 'utf8')
    expect(html).not.toContain('Secret plans')
    expect(html).not.toContain('secret plans')
    expect(html).toContain('data-sv-gate="encrypted"')
    const boot = JSON.parse(/data-sv-boot>([^<]*)<\/script>\n<\/main>/.exec(html)![1]!)
    const salt = Buffer.from(boot.encrypted.salt, 'base64')
    const right = await deriveKey('correct horse', salt, boot.encrypted.iterations)
    const data = JSON.parse((await decrypt(right, await readFile(path.join(r.folder, 'data.enc')))).toString('utf8'))
    expect(data.title).toBe('Secret plans')
    expect((await decrypt(right, await readFile(path.join(r.folder, 'media/video.enc')))).equals(VIDEO)).toBe(true)
    const wrong = await deriveKey('wrong horse', salt, boot.encrypted.iterations)
    await expect(decrypt(wrong, await readFile(path.join(r.folder, 'data.enc')))).rejects.toThrow()
    const zipped = await readFile(r.zip)
    expect(zipped.includes(Buffer.from('Secret plans'))).toBe(false)
  })

  it('every stylesheet, script and import the exported page loads is a file in the export', async () => {
    const lib = await library()
    const share = await saveShare(lib, 'tour', {}, 'person')
    for (const opts of [undefined, { password: 'correct horse' }]) {
      const r = await exportPage(lib, WEB, (await lib.get('tour'))!, share, defaultSettings(), opts)
      const html = await readFile(path.join(r.folder, 'index.html'), 'utf8')
      const wanted = new Set<string>()
      for (const m of html.matchAll(/(?:href|src)="(s\/[^"?#]+)"/g)) wanted.add(m[1]!)
      for (const rel of [...wanted].filter((f) => f.endsWith('.js'))) {
        const code = await readFile(path.join(r.folder, rel), 'utf8').catch(() => '')
        for (const m of code.matchAll(/\bfrom\s+'\.\/([^']+\.js)'/g)) wanted.add(`s/${m[1]}`)
      }
      expect(wanted.size).toBeGreaterThan(5)
      expect([...wanted].filter((f) => !r.files.includes(f))).toEqual([])
    }
  })

  it('crc32 matches the standard check value', () => {
    expect((crc32(Buffer.from('123456789')) ^ 0xffffffff) >>> 0).toBe(0xcbf43926)
  })
})

describe('share MCP tools', () => {
  it('share, change, list, export and stop', async () => {
    const lib = await library()
    const t = { deps: { library: lib, dataDir: lib.dataDir, playerBase: async () => undefined }, rt: runtimeFor({ library: lib, dataDir: lib.dataDir, webDir: WEB, now: () => new Date() }) }
    await expect(shareSettingsTool(t, { id: 'tour', speed: 2 })).rejects.toThrow(/not shared/)
    const made = await shareTool(t, { id: 'tour', privacy: 'password', password: 'abcd1234' })
    expect(made.share.privacy).toBe('password')
    expect(made.share.by).toBe('agent')
    expect(made.links).toEqual([])
    expect(made.note).toMatch(/Sharing on this network is off/)
    expect(JSON.stringify(made)).not.toContain('abcd1234')
    expect((await shareSettingsTool(t, { id: 'tour', speed: 2 })).share.speed).toBe(2)
    expect((await sharesTool(t, { query: 'secret' })).shares).toHaveLength(1)
    expect((await sharesTool(t, { query: 'nothing' })).shares).toHaveLength(0)
    const out = await exportTool(t, { id: 'tour' }, WEB)
    expect(out.files).toContain('index.html')
    await writeSettings(lib.dataDir, { ...defaultSettings(), policy: { ...defaultSettings().policy, linkPrivacy: 'person' } })
    await expect(shareTool(t, { id: 'tour', privacy: 'link' })).rejects.toThrow(/only the library owner/)
    expect((await stopTool(t, { id: 'tour' })).stopped).toBe(true)
    expect((await sharesTool(t, {})).shares).toHaveLength(0)
    await expect(shareTool(t, { id: 'nope' })).rejects.toThrow(/no recording/)
  })
})

describe('share helpers', () => {
  it('reads times, VTT, CTAs; escapes HTML and script JSON', () => {
    expect(parseTime('1m20s')).toBe(80_000)
    expect(parseTime('80s')).toBe(80_000)
    expect(parseTime('80')).toBe(80_000)
    expect(parseTime('1:20')).toBe(80_000)
    expect(parseTime('1h2m3s')).toBe(3_723_000)
    expect(parseTime('nonsense')).toBeUndefined()
    expect(timeParam(80_500)).toBe('1m20s')
    expect(parseVtt('WEBVTT\n\n00:00:01.500 --> 00:00:03.000\nHello <b>you</b>\n\n2\n00:01:00.000 --> 00:01:02.000\nLater')).toEqual([{ startMs: 1500, text: 'Hello you' }, { startMs: 60_000, text: 'Later' }])
    expect(ctasFrom({ buttons: [{ text: 'Go', href: 'http://a.example/' }, { label: 'x', url: 'data:text/html,1' }] })).toEqual([{ label: 'Go', url: 'http://a.example/', show: 'whole' }])
    // engage's own shape: disabled and suggested CTAs stay off the page; the timing comes along.
    expect(ctasFrom({ ctas: [
      { id: 'cta-1', label: 'On', url: 'https://a.example/', show: 'window', startMs: 1000, endMs: 4000, enabled: true, source: 'manual' },
      { id: 'cta-2', label: 'Off', url: 'https://a.example/off', enabled: false, source: 'manual' },
      { id: 'cta-3', label: 'Suggested', url: 'https://a.example/s', enabled: true, source: 'suggested' },
      { id: 'cta-4', label: 'End', url: 'https://a.example/e', show: 'end' },
    ] })).toEqual([
      { id: 'cta-1', label: 'On', url: 'https://a.example/', show: 'window', startMs: 1000, endMs: 4000 },
      { id: 'cta-4', label: 'End', url: 'https://a.example/e', show: 'end' },
    ])
    expect([ctaVisible({ show: 'end' }, 16_999, 20_000), ctaVisible({ show: 'end' }, 17_000, 20_000), ctaVisible({ show: 'window', startMs: 1000, endMs: 4000 }, 4000, 20_000), ctaVisible({ show: 'whole' }, 0, 0)]).toEqual([false, true, false, true])
    expect([ctaOn({ show: 'window', startMs: 1000, endMs: 4000 }, 1000, 20_000), ctaOn({ show: 'end' }, 0, 0)]).toEqual([true, false])
    expect(embedCommand({ source: 'formrec-embed', command: 'seek', ms: 3000 })).toEqual({ command: 'seek', ms: 3000 })
    expect(embedCommand({ source: 'formrec-embed', command: 'seek', ms: -1 })).toBeUndefined()
    expect(embedCommand({ source: 'other', command: 'play' })).toBeUndefined()
    expect(embedCommand('play')).toBeUndefined()
    expect(requestUploadUrl('/r/abc', { durationMs: 1500.4, note: ' hi ', name: '' })).toBe('/r/abc?durationMs=1500&note=hi')
    expect(ctasFrom(null)).toEqual([])
    expect(esc('<a href="x">\'&')).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;')
    expect(jsonScript({ t: '</script><script>' })).not.toContain('</script>')
    const s = draftShare(defaultSettings())
    expect(s.privacy).toBe('link')
    expect(mergeSettings(defaultSettings(), { policy: { downloads: false } }).policy).toMatchObject({ downloads: false, linkPrivacy: 'everyone' })
    expect(() => mergeSettings(defaultSettings(), { hostedAt: 'javascript:alert(1)' })).toThrow()
    expect(embedCode('https://10.0.0.2:8772/v/AAAAAAAAAAAAAAAAAAAAAA', 'T "q"', { autoplay: '1' }).fixed).toContain('/e/AAAAAAAAAAAAAAAAAAAAAA?autoplay=1')
  })

  it('the viewer keyboard map, speeds and the watch-later reminder', () => {
    expect(keyAction('k')).toBe('toggle')
    expect(keyAction('K')).toBe('toggle')
    expect(keyAction(' ')).toBe('toggle')
    expect(keyAction('ArrowLeft')).toBe('back')
    expect(keyAction('l')).toBe('forward')
    expect(keyAction('f')).toBe('fullscreen')
    expect(keyAction('p')).toBe('pip')
    expect(keyAction('t')).toBe('theatre')
    expect(keyAction('q')).toBeUndefined()
    expect(nextSpeed(1, 1)).toBe(1.2)
    expect(nextSpeed(2.5, 1)).toBe(2.5)
    expect(nextSpeed(0.5, -1)).toBe(0.5)
    const ics = reminderIcs({ url: 'https://x.example/v/a', title: 'A, b; c', savedAt: '' }, new Date('2026-11-10T15:00:00'))
    expect(ics).toContain('BEGIN:VEVENT')
    expect(ics).toContain('SUMMARY:Watch: A\\, b\\; c')
    expect(ics).toMatch(/DTSTART:20261111T\d{6}Z/)
  })

  it('the owner modal builds links at a time, embeds, email and social links', () => {
    const link = 'https://192.168.1.5:8772/v/AAAAAAAAAAAAAAAAAAAAAA'
    expect(linkAt(link, 81_000)).toBe(`${link}?t=1m21s`)
    expect(linkAt(link, 200)).toBe(link)
    const code = embedHtml(link, 'A "b"', { fixed: false, autoplay: true, muted: true, hideTitle: true, t: 5000 })
    expect(code).toContain('/e/AAAAAAAAAAAAAAAAAAAAAA?autoplay=1&amp;muted=1&amp;hide_title=1&amp;t=5s')
    expect(code).toContain('padding-bottom:56.25%')
    expect(code).toContain('title="A &quot;b&quot;"')
    expect(embedHtml(link, 'x', { fixed: true, autoplay: false, muted: false, hideTitle: false })).toContain('width="640" height="360"')
    expect(emailHtml(link, 'T', `${link}/gif`)).toContain('<img src=')
    expect(SOCIAL_BUTTONS.map((s) => s.id)).toEqual(['linkedin', 'x', 'facebook', 'gmail', 'email'])
    expect(parseList('A@x.com, b@y.org;c@z.net')).toEqual(['a@x.com', 'b@y.org', 'c@z.net'])
  })
})

/** Share's Make poster, GIF and MP4 (R3-01, R3-26, R3-28) on a two-second clip FFmpeg makes; skipped without FFmpeg. */
describe('share media made with FFmpeg', async () => {
  const ffmpeg = ffmpegPath()
  const present = await hasFfmpeg(ffmpeg)
  it.skipIf(!present)('makes a poster, a looping GIF and an MP4 the owner can download', async () => {
    const lib = new Library(await tempDir('formrec-share-ff-'))
    const dir = await lib.prepare('clip')
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libvpx', '-b:v', '200k', '-c:a', 'libopus', '-shortest', path.join(dir, 'video.webm')])
    await lib.save({ formrec: 1, id: 'clip', title: 'Clip', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'camera', video: 'video.webm', durationMs: 2000, chapters: [] })
    const rec = await lib.get('clip')
    expect(await makePoster(lib, rec)).toBe(POSTER)
    expect(await makeGif(lib, rec)).toBe(GIF)
    expect(await makeMp4(lib, rec)).toBe(MP4)
    const jpg = await readFile(path.join(dir, POSTER))
    expect([jpg[0], jpg[1]]).toEqual([0xff, 0xd8])
    const gif = await readFile(path.join(dir, GIF))
    expect(gif.subarray(0, 6).toString('latin1')).toBe('GIF89a')
    expect(gif.includes(Buffer.from('NETSCAPE2.0'))).toBe(true)
    const mp4 = await readFile(path.join(dir, MP4))
    expect(mp4.subarray(4, 8).toString('latin1')).toBe('ftyp')
    const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path.join(dir, MP4)], { encoding: 'utf8' })
    expect(probe.split('\n').filter(Boolean).sort()).toEqual(['aac', 'h264'])
    // No temporary file is left behind.
    const { readdir } = await import('node:fs/promises')
    expect((await readdir(dir)).filter((n) => n.includes('.tmp'))).toEqual([])
  }, 120_000)

  it.skipIf(!present)('refuses a recording with no picture', async () => {
    const lib = new Library(await tempDir('formrec-share-ff-'))
    await lib.prepare('voice')
    await lib.save({ formrec: 1, id: 'voice', title: 'Voice', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z', mode: 'audio', video: 'video.webm', durationMs: 2000, chapters: [] })
    await expect(makePoster(lib, await lib.get('voice'))).rejects.toMatchObject({ status: 409 })
  })
})

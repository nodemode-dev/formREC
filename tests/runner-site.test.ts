import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { recordWalkthrough } from '../src/runner/headless.js'
import { parseWalkthrough, type Walkthrough } from '../src/model/walkthrough.js'
import { ffmpegAvailable } from '../src/runner/capture.js'
import { loginFlow } from '../src/runner/login.js'
import { listStates, readState } from '../src/runner/states.js'
import { inspectPage } from '../src/runner/inspect.js'
import { OVERLAY_SCRIPT } from '../src/runner/overlay.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'
import { BASIC, SITE_PASSWORD, SITE_TOKEN, startSite, type Site } from './fixtures/runner-site.js'

let site: Site
let browser: Browser
const hasFfmpeg = ffmpegAvailable()

beforeAll(async () => {
  site = await startSite()
  browser = await chromium.launch()
})
afterAll(async () => {
  await browser.close()
  await site.close()
})

function parse(input: unknown): Walkthrough {
  const result = parseWalkthrough(input)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.walkthrough
}

const fast = { minHoldMs: 0, cursorMs: 50, settleMs: 100, typingDelayMs: 5 }

function probe(file: string): { width: number; height: number; codec: string } {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'json', file], { encoding: 'utf8' })
  const s = (JSON.parse(out) as { streams: { width: number; height: number; codec_name: string }[] }).streams[0]!
  return { width: s.width, height: s.height, codec: s.codec_name }
}

describe('the runner on an ordinary website', () => {
  it('uses every new action, follows tabs, answers dialogs and masks a typed secret everywhere', async () => {
    const data = await tempDir()
    const library = new Library(data)
    const uploads = path.join(data, 'up')
    await mkdir(uploads)
    await writeFile(path.join(uploads, 'notes.txt'), 'hello upload')
    const walk = parse({
      formrec: 1,
      title: 'Order with every control',
      goal: 'Show how to place an order on the fixture shop',
      baseUrl: site.url,
      viewport: { width: 900, height: 700 },
      pace: fast,
      steps: [
        { id: 'open', title: 'The form', say: 'The order form.', action: { kind: 'goto', url: '/' } },
        { id: 'name', title: 'Name', action: { kind: 'fill', target: { label: 'Name' }, value: 'Grace' } },
        { id: 'code', title: 'Code', say: 'The code is typed from a secret.', action: { kind: 'fill', target: { label: 'Access code' }, secret: 'SITE_CODE' } },
        { id: 'size', title: 'Size', action: { kind: 'select', target: { label: 'Size' }, label: 'Large' } },
        { id: 'news', title: 'Subscribe', action: { kind: 'check', target: { label: 'Subscribe' } } },
        { id: 'unnews', title: 'Unsubscribe', action: { kind: 'uncheck', target: { label: 'Subscribe' } } },
        { id: 'renews', title: 'Subscribe again', action: { kind: 'check', target: { role: 'checkbox' } } },
        { id: 'submit', title: 'Submit', action: { kind: 'click', target: { role: 'button', name: 'Submit' } } },
        { id: 'sent', title: 'Sent', action: { kind: 'waitFor', text: 'sent Grace l true' } },
        { id: 'upload', title: 'Attach', action: { kind: 'upload', target: { label: 'Attachment' }, files: ['notes.txt'] } },
        { id: 'uploaded', title: 'Attached', action: { kind: 'waitFor', text: 'file=notes.txt:12' } },
        { id: 'chooser', title: 'Chooser', action: { kind: 'upload', target: { role: 'button', name: 'Choose a file' }, files: ['notes.txt'] } },
        { id: 'drag', title: 'Drag', action: { kind: 'drag', target: { text: 'Drag me' }, to: { testId: 'drop' } } },
        { id: 'dropped', title: 'Dropped', action: { kind: 'waitFor', target: { text: 'Dropped', exact: true } } },
        { id: 'dismiss', title: 'Cancel by default', action: { kind: 'click', target: { role: 'button', name: 'Confirm order' } } },
        { id: 'cancelled', title: 'Cancelled', action: { kind: 'waitFor', text: 'cancelled' } },
        { id: 'accept', title: 'Accept dialogs', action: { kind: 'dialog', response: 'accept' } },
        { id: 'confirm', title: 'Confirm', action: { kind: 'click', target: { role: 'button', name: 'Confirm order' } } },
        { id: 'confirmed', title: 'Confirmed', action: { kind: 'waitFor', text: 'confirmed' } },
        { id: 'hover', title: 'Hover', action: { kind: 'hover', target: { role: 'link', name: 'Docs' } } },
        { id: 'docs', title: 'Docs in a new tab', action: { kind: 'click', target: { role: 'link', name: 'Docs' } } },
        { id: 'docs-open', title: 'Docs open', action: { kind: 'waitFor', text: 'Documentation' } },
        { id: 'slow', title: 'A slow page', action: { kind: 'goto', url: '/slow' } },
        { id: 'ready', title: 'Wait for it', action: { kind: 'waitFor', text: 'Ready now', networkIdle: true } },
        { id: 'back', title: 'Back', action: { kind: 'back' } },
        { id: 'at-docs', title: 'At docs', action: { kind: 'waitFor', url: '/docs' } },
        { id: 'forward', title: 'Forward', action: { kind: 'forward' } },
        { id: 'reload', title: 'Reload', action: { kind: 'reload' } },
        { id: 'scroll', title: 'Scroll', action: { kind: 'scroll', by: { y: 200 } } },
        { id: 'keys', title: 'Keys', action: { kind: 'press', key: 'Tab', times: 2 } },
      ],
    })
    const rec = await recordWalkthrough(walk, {
      library,
      browser,
      env: { FORMREC_SECRET_SITE_CODE: SITE_PASSWORD },
      uploadDir: uploads,
    })
    const errors = rec.chapters.filter((c) => c.error).map((c) => `${c.stepId}: ${c.error}`)
    expect(errors).toEqual([])
    expect(rec.summary).toBe('Show how to place an order on the fixture shop')
    // The secret reached the site...
    expect(site.submitted).toContainEqual({ name: 'Grace', code: SITE_PASSWORD, size: 'l', news: true })
    // ...and nothing FormRec wrote holds it.
    const dir = library.folder(rec.id)
    for (const file of await readdir(dir)) {
      const bytes = await readFile(path.join(dir, file))
      expect(bytes.includes(Buffer.from(SITE_PASSWORD)), file).toBe(false)
    }
    expect(JSON.parse(await readFile(path.join(dir, 'walkthrough.json'), 'utf8')).steps[2].action).toEqual({
      kind: 'fill',
      target: { label: 'Access code' },
      secret: 'SITE_CODE',
    })
    expect(rec.chapters.find((c) => c.stepId === 'docs-open')?.pageUrl).toBe(`${site.url}/docs`)
    if (hasFfmpeg) expect(probe(path.join(dir, 'video.webm'))).toMatchObject({ width: 900, height: 700, codec: 'vp9' })
  }, 180_000)

  it('refuses a missing secret before it writes anything, and names it without a value', async () => {
    const library = new Library(await tempDir())
    const walk = parse({
      formrec: 1,
      title: 'Missing',
      baseUrl: site.url,
      steps: [{ id: 'a', title: 'a', action: { kind: 'fill', target: { label: 'Name' }, secret: 'NOPE' } }],
    })
    await expect(recordWalkthrough(walk, { library, browser, env: {} })).rejects.toThrow(/NOPE.*FORMREC_SECRET_NOPE/)
    expect(await library.list()).toEqual([])
  })

  it('records an upload through a symlink out of the upload folder as a failed step', async () => {
    const data = await tempDir()
    const uploads = path.join(data, 'up')
    await mkdir(uploads)
    await writeFile(path.join(data, 'outside.txt'), 'x')
    await symlink(path.join(data, 'outside.txt'), path.join(uploads, 'link.txt'))
    const rec = await recordWalkthrough(
      parse({
        formrec: 1,
        title: 'Escape',
        baseUrl: site.url,
        pace: fast,
        steps: [{ id: 'up', title: 'up', action: { kind: 'upload', target: { label: 'Attachment' }, files: ['link.txt'] } }],
      }),
      { library: new Library(data), browser, uploadDir: uploads, quality: 'standard' },
    )
    expect(rec.chapters[0]?.error).toMatch(/outside the upload folder/)
  }, 60_000)
})

describe('signed-in state', () => {
  it('formrec login saves a state the person made, and a walkthrough records signed in with it', async () => {
    const data = await tempDir()
    const saved = await loginFlow({
      url: `${site.url}/login`,
      name: 'fixture',
      dataDir: data,
      browser,
      done: async (p) => {
        await p.goto(`${site.url}/session`)
      },
    })
    expect(saved.cookies).toBe(1)
    expect((await stat(saved.file)).mode & 0o777).toBe(0o600)
    expect((await listStates(data)).map((s) => s.name)).toEqual(['fixture'])
    expect((await readState(data, 'fixture')).cookies[0]?.value).toBe(SITE_TOKEN)
    const library = new Library(data)
    const rec = await recordWalkthrough(
      parse({
        formrec: 1,
        title: 'Signed in',
        baseUrl: site.url,
        auth: { state: 'fixture' },
        pace: fast,
        steps: [
          { id: 'private', title: 'Private', action: { kind: 'goto', url: '/private' } },
          { id: 'welcome', title: 'Welcome', action: { kind: 'waitFor', text: 'Welcome back' } },
        ],
      }),
      { library, browser },
    )
    expect(rec.chapters.map((c) => c.error)).toEqual([undefined, undefined])
    const files = await readdir(library.folder(rec.id))
    for (const f of files) expect((await readFile(path.join(library.folder(rec.id), f))).includes(Buffer.from(SITE_TOKEN)), f).toBe(false)
  }, 120_000)

  it('sends basic auth, headers and cookies from secrets to the site origin', async () => {
    const data = await tempDir()
    await mkdir(path.join(data, 'runner'), { recursive: true })
    await writeFile(path.join(data, 'runner', 'secrets.json'), JSON.stringify({ BASIC_PW: BASIC.pass, TOKEN: SITE_TOKEN }), { mode: 0o600 })
    const rec = await recordWalkthrough(
      parse({
        formrec: 1,
        title: 'Auth',
        baseUrl: site.url,
        auth: {
          basic: { username: BASIC.user, password: { secret: 'BASIC_PW' } },
          headers: { 'X-Token': { secret: 'TOKEN' } },
          cookies: [{ name: 'session', value: { secret: 'TOKEN' }, url: site.url }],
        },
        pace: fast,
        capture: { quality: 'standard' },
        steps: [
          { id: 'basic', title: 'Basic', action: { kind: 'goto', url: '/basic' } },
          { id: 'b-ok', title: 'ok', action: { kind: 'waitFor', text: 'Basic ok' } },
          { id: 'header', title: 'Header', action: { kind: 'goto', url: '/header' } },
          { id: 'h-ok', title: 'ok', action: { kind: 'waitFor', text: 'Header ok' } },
          { id: 'private', title: 'Cookie', action: { kind: 'goto', url: '/private' } },
          { id: 'c-ok', title: 'ok', action: { kind: 'waitFor', text: 'Welcome back' } },
        ],
      }),
      { library: new Library(data), browser, env: {} },
    )
    expect(rec.chapters.filter((c) => c.error)).toEqual([])
  }, 120_000)
})

describe('page settings', () => {
  it('emulates locale, time zone, colour scheme and scale, and a named device', async () => {
    const library = new Library(await tempDir())
    const rec = await recordWalkthrough(
      parse({
        formrec: 1,
        title: 'Emulation',
        baseUrl: site.url,
        viewport: { width: 640, height: 480 },
        page: { locale: 'fr-FR', timezoneId: 'Asia/Tokyo', colorScheme: 'dark', deviceScaleFactor: 2 },
        pace: fast,
        steps: [
          { id: 'open', title: 'open', action: { kind: 'goto', url: '/emulation' } },
          { id: 'see', title: 'see', action: { kind: 'waitFor', text: 'lang=fr-FR tz=Asia/Tokyo dark=true dpr=2 width=640', timeoutMs: 3000 } },
        ],
      }),
      { library, browser },
    )
    expect(rec.chapters.map((c) => c.error)).toEqual([undefined, undefined])
    if (hasFfmpeg) expect(probe(path.join(library.folder(rec.id), 'video.webm'))).toMatchObject({ width: 1280, height: 960 })
    const phone = await recordWalkthrough(
      parse({
        formrec: 1,
        title: 'Phone',
        baseUrl: site.url,
        page: { device: 'iPhone 13' },
        pace: fast,
        steps: [
          { id: 'open', title: 'open', action: { kind: 'goto', url: '/emulation' } },
          { id: 'see', title: 'see', action: { kind: 'waitFor', text: 'dpr=3 width=980 mobile=true touch=true', timeoutMs: 3000 } },
        ],
      }),
      { library, browser },
    )
    expect(phone.chapters.map((c) => c.error)).toEqual([undefined, undefined])
    expect(phone.viewport).toEqual({ width: 390, height: 664 })
  }, 120_000)

  it('refuses an unknown device by name before recording', async () => {
    const library = new Library(await tempDir())
    const walk = parse({ formrec: 1, title: 'x', page: { device: 'iPhone 99' }, steps: [{ id: 'a', title: 'a' }] })
    await expect(recordWalkthrough(walk, { library, browser })).rejects.toThrow(/unknown device "iPhone 99"; try "iPhone/)
    expect(await library.list()).toEqual([])
  })
})

describe('the secret mask in the overlay', () => {
  it('covers a plain text field with dots that follow what is typed', async () => {
    const context = await browser.newContext({ viewport: { width: 600, height: 400 } })
    // Open the overlay's closed shadow root for the test only, so its mask can be read.
    await context.addInitScript(() => {
      const attach = Element.prototype.attachShadow
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        return attach.call(this, { ...init, mode: 'open' })
      }
    })
    await context.addInitScript(OVERLAY_SCRIPT)
    const p = await context.newPage()
    await p.goto(site.url)
    const field = p.getByLabel('Access code')
    await field.evaluate((el) => (window as unknown as { __formrec: { mask(e: Element): void } }).__formrec.mask(el))
    await field.pressSequentially('abcd')
    await p.waitForTimeout(100)
    const mask = await p.evaluate(() => {
      const host = document.querySelector('formrec-overlay')!
      const m = host.shadowRoot!.querySelector('[data-formrec-mask]') as HTMLElement
      const r = m.getBoundingClientRect()
      return { text: m.textContent, w: r.width, h: r.height }
    })
    const box = (await field.boundingBox())!
    expect(mask.text).toBe('••••')
    expect(mask.w).toBeCloseTo(box.width, 0)
    expect(mask.h).toBeCloseTo(box.height, 0)
    await p.screenshot({ path: path.join(await tempDir(), 'mask.png') })
    await context.close()
  })
})

describe('formrec_inspect_page', () => {
  it('lists controls with targets a walkthrough can use as is', async () => {
    const found = await inspectPage({ url: site.url }, { dataDir: await tempDir(), browser })
    expect(found.title).toBe('Order form')
    expect(found.headings).toContain('Order form')
    const byName = new Map(found.elements.map((e) => [e.name, e]))
    expect(byName.get('Submit')?.target).toEqual({ role: 'button', name: 'Submit' })
    expect(byName.get('Docs')).toMatchObject({ target: { role: 'link', name: 'Docs' }, href: `${site.url}/docs` })
    expect(found.elements.find((e) => e.tag === 'select')).toMatchObject({ options: ['Small', 'Medium', 'Large'] })
    expect(found.elements.find((e) => e.target.testId === 'drop')).toBeUndefined()
  }, 60_000)

  it('refuses addresses that are not http or https', async () => {
    await expect(inspectPage({ url: 'file:///etc/passwd' }, { dataDir: await tempDir(), browser })).rejects.toThrow(/only opens http and https/)
  })
})

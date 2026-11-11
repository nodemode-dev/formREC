import { describe, expect, it } from 'vitest'
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseWalkthrough, secretNames, type Walkthrough } from '../src/model/walkthrough.js'
import { Masker, MASK, readSecretsFile, resolveSecrets, secretsFile } from '../src/runner/secrets.js'
import { listStates, readState, stateFile } from '../src/runner/states.js'
import { confineUploads } from '../src/runner/uploads.js'
import { contextSetup, findDevice } from '../src/runner/context.js'
import { readingMs } from '../src/runner/locate.js'
import { toElement } from '../src/runner/inspect.js'
import { recorderBrowsers, launchHelp } from '../src/runner/browsers.js'
import { FORMAT_EXAMPLES, WALKTHROUGH_FORMAT } from '../src/runner/format-doc.js'
import { tempDir } from './helpers.js'

const EXAMPLES = path.join(import.meta.dirname, '..', 'examples')

function parse(input: unknown): Walkthrough {
  const result = parseWalkthrough(input)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.walkthrough
}

const base = { formrec: 1, title: 't' }
const step = (action: unknown) => ({ ...base, steps: [{ id: 's', title: 's', action }] })

describe('the walkthrough format, extended', () => {
  it('still reads every 0.3 walkthrough and every example, with no codebase needed', async () => {
    for (const file of (await readdir(EXAMPLES)).filter((f) => f.endsWith('.json'))) {
      const result = parseWalkthrough(JSON.parse(await readFile(path.join(EXAMPLES, file), 'utf8')))
      expect(result.ok, `${file}: ${result.ok ? '' : result.errors.join('; ')}`).toBe(true)
    }
    const web = parse(JSON.parse(await readFile(path.join(EXAMPLES, 'web-wikipedia-search.json'), 'utf8')))
    expect(web.codebase).toBeUndefined()
  })

  it('parses every example in the format doc, and the doc names every action', () => {
    for (const example of Object.values(FORMAT_EXAMPLES)) expect(parseWalkthrough(example).ok).toBe(true)
    for (const kind of ['goto', 'click', 'dblclick', 'hover', 'drag', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'upload', 'scroll', 'wait', 'waitFor', 'dialog', 'tab', 'back', 'forward', 'reload']) {
      expect(WALKTHROUGH_FORMAT).toContain(kind)
    }
    expect(WALKTHROUGH_FORMAT).not.toMatch(/—/)
  })

  it('accepts the new actions and refuses the ambiguous ones', () => {
    const ok = [
      { kind: 'select', target: { label: 'Size' }, label: 'Large' },
      { kind: 'select', target: { label: 'Size' }, values: ['a', 'b'] },
      { kind: 'check', target: { role: 'checkbox', name: 'Agree' } },
      { kind: 'upload', target: { label: 'File' }, files: ['a/b.pdf'] },
      { kind: 'drag', target: { text: 'A' }, to: { testId: 'b' } },
      { kind: 'press', key: 'Control+A', times: 2 },
      { kind: 'scroll', by: { y: 300 } },
      { kind: 'waitFor', networkIdle: true },
      { kind: 'dialog', response: 'accept', promptText: 'yes' },
      { kind: 'tab', to: 'newest' },
      { kind: 'fill', target: { placeholder: 'Password' }, secret: 'PW' },
      { kind: 'back' },
    ]
    for (const a of ok) expect(parseWalkthrough(step(a)).ok, JSON.stringify(a)).toBe(true)
    const bad = [
      { kind: 'select', target: { label: 'Size' }, value: 'a', label: 'b' },
      { kind: 'fill', target: { label: 'x' }, value: 'a', secret: 'B' },
      { kind: 'fill', target: { label: 'x' } },
      { kind: 'upload', target: { label: 'x' }, files: ['../etc/passwd'] },
      { kind: 'upload', target: { label: 'x' }, files: ['/etc/passwd'] },
      { kind: 'scroll' },
      { kind: 'waitFor' },
      { kind: 'fill', target: { label: 'x' }, secret: 'not a name' },
      { kind: 'click', target: { nth: 2 } },
    ]
    for (const a of bad) expect(parseWalkthrough(step(a)).ok, JSON.stringify(a)).toBe(false)
  })

  it('checks page settings and auth names', () => {
    expect(parseWalkthrough({ ...step({ kind: 'back' }), page: { locale: 'fr-FR', timezoneId: 'America/Argentina/Buenos_Aires', deviceScaleFactor: 2 } }).ok).toBe(true)
    expect(parseWalkthrough({ ...step({ kind: 'back' }), page: { locale: 'not a locale' } }).ok).toBe(false)
    expect(parseWalkthrough({ ...step({ kind: 'back' }), page: { deviceScaleFactor: 4 } }).ok).toBe(false)
    expect(parseWalkthrough({ ...step({ kind: 'back' }), auth: { state: '../x' } }).ok).toBe(false)
    expect(parseWalkthrough({ ...step({ kind: 'back' }), auth: { headers: { Authorization: 'Bearer x' } } }).ok).toBe(false)
  })

  it('lists every secret name a walkthrough uses', () => {
    const walk = parse({
      ...step({ kind: 'fill', target: { label: 'p' }, secret: 'PW' }),
      baseUrl: 'https://x.test',
      auth: { headers: { 'X-T': { secret: 'TOKEN' } }, basic: { username: 'u', password: { secret: 'BASIC' } }, cookies: [{ name: 'c', value: { secret: 'TOKEN' }, url: 'https://x.test' }] },
    })
    expect(secretNames(walk).sort()).toEqual(['BASIC', 'PW', 'TOKEN'])
  })
})

describe('secrets', () => {
  it('come from FORMREC_SECRET_* first, then the secrets file, and a missing one is named, never valued', () => {
    const values = resolveSecrets(['A', 'B'], { env: { FORMREC_SECRET_A: 'from-env' }, file: { A: 'from-file', B: 'b-file' } })
    expect([...values]).toEqual([['A', 'from-env'], ['B', 'b-file']])
    expect(() => resolveSecrets(['A', 'C'], { env: { FORMREC_SECRET_A: 'x' } })).toThrow(/missing secrets C: set FORMREC_SECRET_C/)
  })

  it('the secrets file must be private, a regular file and JSON of strings', async () => {
    const data = await tempDir()
    const file = secretsFile(data)
    expect(await readSecretsFile(file)).toEqual({})
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ PW: 'hunter2' }), { mode: 0o644 })
    await chmod(file, 0o644)
    await expect(readSecretsFile(file)).rejects.toThrow(/can be read by others/)
    await chmod(file, 0o600)
    expect(await readSecretsFile(file)).toEqual({ PW: 'hunter2' })
    await writeFile(file, '{"PW": 1, "leak": "hunter2"', { mode: 0o600 })
    const error = await readSecretsFile(file).catch((e: Error) => e.message)
    expect(error).toMatch(/not JSON/)
    expect(error).not.toContain('hunter2')
    const link = path.join(data, 'link.json')
    await symlink(file, link)
    await expect(readSecretsFile(link)).rejects.toThrow(/ELOOP|cannot read/)
  })

  it('the masker hides every value, longest first, also percent-encoded, in text and JSON', () => {
    const m = new Masker(['p@ss word', 'p@ss'])
    expect(m.text('typed p@ss word and p@ss')).toBe(`typed ${MASK} and ${MASK}`)
    expect(m.text('https://x.test/?q=p%40ss%20word')).toBe(`https://x.test/?q=${MASK}`)
    expect(m.json({ a: ['p@ss'], b: 1 })).toEqual({ a: [MASK], b: 1 })
    expect(new Masker([]).json({ a: 'p@ss' })).toEqual({ a: 'p@ss' })
  })
})

describe('signed-in states and uploads', () => {
  it('state names are confined to the states folder; contents are checked and never echoed', async () => {
    const data = await tempDir()
    expect(() => stateFile(data, '../../etc/passwd')).toThrow(/state names/)
    await expect(readState(data, 'shop')).rejects.toThrow(/formrec login <url> --name shop/)
    await mkdir(path.join(data, 'runner', 'states'), { recursive: true })
    await writeFile(stateFile(data, 'bad'), JSON.stringify({ cookies: 'secret-cookie' }))
    const error = await readState(data, 'bad').catch((e: Error) => e.message)
    expect(error).toMatch(/not a Playwright storage state/)
    expect(error).not.toContain('secret-cookie')
    await writeFile(path.join(data, 'runner', 'states', 'Not Valid.json'), '{}')
    expect((await listStates(data)).map((s) => s.name)).toEqual(['bad'])
  })

  it('uploads resolve inside the upload folder only, and never send secret-looking files', async () => {
    const dir = await tempDir()
    await writeFile(path.join(dir, 'a.txt'), 'a')
    await writeFile(path.join(dir, '.env'), 'X=1')
    await writeFile(path.join(path.dirname(dir), `outside-${path.basename(dir)}.txt`), 'o')
    await symlink(path.join(path.dirname(dir), `outside-${path.basename(dir)}.txt`), path.join(dir, 'out.txt'))
    expect(await confineUploads(['a.txt'], dir)).toHaveLength(1)
    await expect(confineUploads(['out.txt'], dir)).rejects.toThrow(/outside the upload folder/)
    await expect(confineUploads(['.env'], dir)).rejects.toThrow(/looks like a secret/)
    await expect(confineUploads(['nope.txt'], dir)).rejects.toThrow(/not in the upload folder/)
    await expect(confineUploads(['a.txt'], path.join(dir, 'missing'))).rejects.toThrow(/does not exist/)
  })
})

describe('page settings and sign-in options', () => {
  it('a named device sets the viewport, scale and touch unless the walkthrough sets its own', async () => {
    const setup = await contextSetup(parse({ ...step({ kind: 'back' }), page: { device: 'Pixel 7', colorScheme: 'dark' } }), { dataDir: await tempDir(), secrets: new Map() })
    expect(setup.viewport).toEqual(findDevice('Pixel 7').viewport)
    expect(setup.options).toMatchObject({ isMobile: true, hasTouch: true, colorScheme: 'dark', bypassCSP: true })
    expect(setup.deviceScaleFactor).toBe(findDevice('Pixel 7').deviceScaleFactor)
    const own = await contextSetup(parse({ ...step({ kind: 'back' }), viewport: { width: 500, height: 900 }, page: { device: 'Pixel 7', bypassCSP: false } }), { dataDir: await tempDir(), secrets: new Map() })
    expect(own.viewport).toEqual({ width: 500, height: 900 })
    expect(own.options.bypassCSP).toBe(false)
  })

  it('headers and basic auth need baseUrl, and are scoped to its origin', async () => {
    const secrets = new Map([['T', 'tok'], ['P', 'pw']])
    await expect(contextSetup(parse({ ...step({ kind: 'back' }), auth: { headers: { 'X-T': { secret: 'T' } } } }), { dataDir: await tempDir(), secrets })).rejects.toThrow(/need baseUrl/)
    const setup = await contextSetup(parse({ ...step({ kind: 'back' }), baseUrl: 'https://site.test/app', auth: { basic: { username: 'u', password: { secret: 'P' } } } }), { dataDir: await tempDir(), secrets })
    expect(setup.options.httpCredentials).toEqual({ username: 'u', password: 'pw', origin: 'https://site.test', send: 'always' })
  })

  it('pacing changes the reading time', () => {
    expect(readingMs('one two three four five', undefined, { wordsPerMinute: 60 })).toBe(5000)
    expect(readingMs('hi', undefined, { minHoldMs: 0 })).toBe(400)
    expect(readingMs('', 300)).toBe(300)
  })

  it('inspect suggests the most stable target an element offers', () => {
    expect(toElement({ tag: 'button', role: 'button', name: 'Save', testId: 'save' }).target).toEqual({ testId: 'save' })
    expect(toElement({ tag: 'button', role: 'button', name: 'Save' }).target).toEqual({ role: 'button', name: 'Save' })
    expect(toElement({ tag: 'input', role: 'textbox', name: '', placeholder: 'Search' }).target).toEqual({ placeholder: 'Search' })
    expect(toElement({ tag: 'input', role: 'textbox', name: '', id: 'q' }).target).toEqual({ selector: '#q' })
    expect(toElement({ tag: 'div', role: 'generic', name: '' }).target).toEqual({ selector: 'div' })
  })

  it('knows which recorder browsers are installed and says what to install when one is missing', () => {
    const found = recorderBrowsers({ PLAYWRIGHT_BROWSERS_PATH: '/nonexistent-browsers' })
    expect(found).toEqual({ root: '/nonexistent-browsers', headless: false, headed: false })
    expect(launchHelp(new Error("browserType.launch: Executable doesn't exist at /x"), true).message).toMatch(/Install the Recorder Browser.*playwright install chromium$/)
    expect(launchHelp(new Error('other'), false).message).toBe('other')
  })
})

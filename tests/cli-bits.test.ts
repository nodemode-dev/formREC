import { describe, expect, it } from 'vitest'
import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from '../src/args.js'
import { loadConfig, DEFAULT_PORT } from '../src/store/config.js'
import { loadToken, tokenMatches } from '../src/server/token.js'
import { version } from '../src/version.js'
import { tempDir } from './helpers.js'

describe('parseArgs', () => {
  it('reads commands, positionals and flags', () => {
    expect(parseArgs(['serve', '--codebase', '/r', '--open', '--repo-url=https://x'])).toEqual({
      command: 'serve', positional: [], flags: { codebase: '/r', open: true, 'repo-url': 'https://x' },
    })
    expect(parseArgs(['record', 'w.json', '--headed'])).toEqual({ command: 'record', positional: ['w.json'], flags: { headed: true } })
    expect(parseArgs([]).command).toBe('help')
  })
})

describe('loadConfig', () => {
  it('defaults to ~/formrec and the family port, loopback only', () => {
    const c = loadConfig({ HOME: '/home/x' })
    expect(c.port).toBe(DEFAULT_PORT)
    expect(c.host).toBe('127.0.0.1')
    expect(loadConfig({ FORMREC_DATA: '/d', FORMREC_PORT: '9000' })).toMatchObject({ dataDir: '/d', port: 9000 })
  })
  it('refuses a bad port', () => {
    expect(() => loadConfig({ FORMREC_PORT: 'eighty' })).toThrow('FORMREC_PORT')
  })
})

describe('token', () => {
  it('makes a 0600 token once and reuses it', async () => {
    const dir = await tempDir()
    const first = await loadToken(dir, {})
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect((await stat(path.join(dir, 'token'))).mode & 0o777).toBe(0o600)
    expect(await loadToken(dir, {})).toBe(first)
  })
  it('replaces a damaged token file', async () => {
    const dir = await tempDir()
    await writeFile(path.join(dir, 'token'), 'short\n')
    const token = await loadToken(dir, {})
    expect((await readFile(path.join(dir, 'token'), 'utf8')).trim()).toBe(token)
  })
  it('takes FORMREC_TOKEN and validates it', async () => {
    const good = 'a'.repeat(40)
    expect(await loadToken('/nonexistent', { FORMREC_TOKEN: good })).toBe(good)
    await expect(loadToken('/nonexistent', { FORMREC_TOKEN: 'short' })).rejects.toThrow('FORMREC_TOKEN')
  })
  it('compares in constant time and refuses empty', () => {
    expect(tokenMatches('abc', 'abc')).toBe(true)
    expect(tokenMatches('abc', 'abd')).toBe(false)
    expect(tokenMatches('abc', 'ab')).toBe(false)
    expect(tokenMatches('abc', null)).toBe(false)
  })
})

describe('version', () => {
  it('reads package.json', () => {
    expect(version()).toMatch(/^\d+\.\d+\.\d+$/)
  })
})

/**
 * The player link secret on folders that are not ideal: a damaged secret file, a file system with no hard links, and a
 * data folder that cannot hold the secret at all. A tool's answer must still arrive, and never with the run's token.
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tempDir } from './helpers.js'

const noLinks = vi.hoisted(() => ({ on: false }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return {
    ...real,
    link: async (from: string, to: string) => {
      if (noLinks.on) throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
      return real.link(from, to)
    },
  }
})

const { playerKey, playerKeyMatches, playerSecretFile } = await import('../src/server/player-link.js')
const { keyLinksIn } = await import('../src/mcp/player-links.js')

describe('the player link secret', () => {
  it('a damaged secret file is replaced, and the new key opens the player', async () => {
    const dir = await tempDir('formrec-plink-store-')
    await mkdir(path.dirname(playerSecretFile(dir)), { recursive: true })
    await writeFile(playerSecretFile(dir), 'cut\n')
    const key = await playerKey(dir, 'tour')
    expect(await playerKeyMatches(dir, 'tour', key)).toBe(true)
    expect((await readFile(playerSecretFile(dir), 'utf8')).trim()).not.toBe('cut')
  })

  it('a file system with no hard links still gets one secret', async () => {
    const dir = await tempDir('formrec-plink-store-')
    noLinks.on = true
    try {
      const keys = await Promise.all(Array.from({ length: 4 }, () => playerKey(dir, 'tour')))
      expect(new Set(keys).size).toBe(1)
      expect(await playerKeyMatches(dir, 'tour', keys[0])).toBe(true)
    } finally {
      noLinks.on = false
    }
  })

  it('an answer is still given when no secret can be kept, with no key and no run token', async () => {
    const root = await tempDir('formrec-plink-store-')
    const file = path.join(root, 'not-a-folder')
    await writeFile(file, 'x')
    const out = await keyLinksIn('open http://127.0.0.1:9/?token=secret#/f/tour now', 'http://127.0.0.1:9/?token=secret', file)
    expect(out).toBe('open http://127.0.0.1:9/#/f/tour now')
  })
})

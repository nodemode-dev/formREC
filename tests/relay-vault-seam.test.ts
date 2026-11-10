/**
 * Nothing the relay reads or writes goes around the seal seam (R4-50). A source scan of every module a relay runs: a raw
 * file read, write, append, copy or stream is allowed only where it is named below with the reason it cannot hold a sealed
 * file, so a new store that reads JSON with readFile (which would break on a sealed file) fails here before it ships.
 */
import { describe, expect, it } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

const ROOTS = ['src/relay', 'src/features/share', 'src/features/engage', 'src/features/sso', 'src/features/mail', 'src/features/workspace', 'src/features/transcripts/store.ts', 'src/features/library/search.ts', 'src/mail', 'src/apps', 'src/store/library.ts', 'src/features/store.ts']
const RAW = /(?<![.\w])(readFile|readFileSync|appendFile|appendFileSync|writeFile|writeFileSync|copyFile|createReadStream|createWriteStream|cp)\(|await open\(/

/** file, a pattern for the line, why it cannot meet a sealed file. */
const ALLOWED: [string, RegExp, string][] = [
  ['src/relay/seal.ts', /./, 'the media format itself: reads and writes the chunked sealed files'],
  ['src/relay/store.ts', /createReadStream\(chunk\)|createWriteStream\((chunk|file)/, 'the plain branch of a staged chunk, taken only when the relay has no seal key'],
  ['src/relay/recsdk/server.ts', /createReadStream\(part\)|createWriteStream\((part|file)/, 'the plain branch of a staged SDK chunk, taken only when the relay has no seal key'],
  ['src/features/share/page.ts', /share\.html/, 'the page template from the client folder, not relay data'],
  ['src/features/share/export.ts', /./, 'the owner\'s export of a share to a folder: runs on the computer, never on a relay'],
  ['src/features/share/media.ts', /./, 'renders share renditions on the computer'],
  ['src/features/engage/handlers.ts', /EBML|subarray\(0, 4\)/, 'reads the first bytes of an upload that was just received in the clear, before it is sealed in place'],
  ['src/features/workspace/people.ts', /readFile\(file\)\.then\(\(\) => file/, 'tests that the saved image exists; the bytes are served through sendFile and its sealed opener'],
  ['src/features/workspace/index.ts', /readFile\(file\)/, 'the loopback image route of the computer'],
  ['src/features/workspace/profiles.ts', /\bcp\(/, 'copies a profile folder on the computer'],
]

async function files(p: string): Promise<string[]> {
  const info = await readdir(p, { withFileTypes: true }).catch(() => undefined)
  if (!info) return [p]
  return (await Promise.all(info.map((e) => (e.isDirectory() ? files(path.join(p, e.name)) : Promise.resolve(e.name.endsWith('.ts') ? [path.join(p, e.name)] : []))))).flat()
}

describe('the seal seam', () => {
  it('has no raw file access in a module a relay runs, except where named', async () => {
    const loose: string[] = []
    const used = new Set<number>()
    for (const root of ROOTS) {
      for (const file of await files(root)) {
        const lines = (await readFile(file, 'utf8')).split('\n')
        lines.forEach((line, i) => {
          if (/^\s*(\*|\/\/|import )/.test(line) || !RAW.test(line)) return
          const at = ALLOWED.findIndex(([f, re]) => f === file.split(path.sep).join('/') && re.test(line))
          if (at < 0) loose.push(`${file}:${i + 1}: ${line.trim()}`)
          else used.add(at)
        })
      }
    }
    expect(loose).toEqual([])
    // every exception still matches something: a stale one hides the next real bypass
    expect([...ALLOWED.keys()].filter((i) => !used.has(i)).map((i) => ALLOWED[i]![0])).toEqual([])
  })
})

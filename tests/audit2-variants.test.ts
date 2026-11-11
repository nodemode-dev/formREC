/**
 * Audit of variants: a value cannot move an absolute address to another site, a value that looks like a key is masked
 * in what a variant keeps and replies with, a private value is not in a reply's titles, progress or errors, and two
 * runs started at once are not both accepted.
 */
import { describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { parseWalkthrough, type Walkthrough } from '../src/model/walkthrough.js'
import { substitute } from '../src/variants/substitute.js'
import { recordVariants, type VariantProgress } from '../src/variants/run.js'
import { Library } from '../src/store/library.js'
import { createApp } from '../src/app.js'
import { tempDir } from './helpers.js'

function parse(input: unknown): Walkthrough {
  const r = parseWalkthrough(input)
  if (!r.ok) throw new Error(r.errors.join('\n'))
  return r.walkthrough
}

const tpl = (url: string, extra: Record<string, unknown> = {}) =>
  parse({
    formrec: 1,
    title: 'T {{v}}',
    summary: '',
    baseUrl: 'http://app.test',
    variables: [{ name: 'v', default: 'x' }, { name: 'p', default: 'x', private: true }],
    steps: [{ id: 'a', title: 'Go {{p}}', say: '', action: { kind: 'goto', url } }],
    ...extra,
  })

describe('addresses with a variable', () => {
  for (const [url, v] of [
    ['http://app.test{{v}}', '@evil.test/'],
    ['http://{{v}}/x', 'evil.test'],
    ['http://app.test/{{v}}', '/evil.test'],
    ['http://app.test\\{{v}}', '@evil.test/'],
    ['{{v}}', 'http://evil.test/'],
    ['{{v}}', 'file:///etc/passwd'],
    ['{{v}}', 'javascript:alert(1)'],
    ['/{{v}}', '/evil.test/x'],
  ] as const) {
    it(`refuses ${url} with ${v}`, () => {
      let origin = ''
      try {
        const out = substitute(tpl(url), { v })
        const s = out.walkthrough.steps[0]!.action
        origin = s?.kind === 'goto' ? new URL(s.url, 'http://app.test').origin : ''
      } catch {
        return
      }
      expect(origin).toBe('http://app.test')
    })
  }
})

describe('what a variant keeps and says', () => {
  const key = 'sk_live_abcdefghijklmnop1234567890'
  it('masks a key-looking value in variantOf and results, and hides a private value from titles, progress and errors', async () => {
    const library = new Library(await tempDir('formrec-audit2-'))
    const walk = parse({
      formrec: 1,
      title: 'T',
      summary: '',
      baseUrl: 'http://app.test',
      variables: [{ name: 'v', default: 'x' }, { name: 'p', default: 'x', private: true }],
      steps: [{ id: 'a', title: 'Hello {{p}}', say: '', action: { kind: 'fill', target: { label: 'L' }, value: '{{v}}' } }],
    })
    const seen: VariantProgress[] = []
    const res = await recordVariants(walk, [{ v: key, p: 'PRIVATEVALUE' }], {
      library,
      onProgress: (p) => seen.push(p),
      record: async (w, o) => {
        o.onStep?.(0, 1, w.steps[0]!)
        if (w.steps[0]!.title.includes('NOPE')) throw new Error('x')
        return library.save({ formrec: 1, id: 'v-one', title: w.steps[0]!.title, summary: '', source: 'agent', createdAt: new Date().toISOString(), video: 'video.webm', durationMs: 1, viewport: { width: 10, height: 10 }, chapters: [] } as never)
      },
    })
    const kept = (await library.get('v-one'))!
    const all = JSON.stringify([res, seen, kept.variantOf])
    expect(all).not.toContain(key)
    expect(all).not.toContain('PRIVATEVALUE')
  })
})

describe('two runs at once', () => {
  it('accepts only one of two simultaneous run requests', async () => {
    const TOKEN = 'w'.repeat(40)
    const app = createApp({ dataDir: await tempDir('formrec-audit2-app-'), token: TOKEN })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    try {
      await app.features.library.save({ formrec: 1, id: 'src-one', title: 'S', summary: '', source: 'agent', createdAt: new Date().toISOString(), video: 'video.webm', durationMs: 1, viewport: { width: 10, height: 10 }, chapters: [] } as never)
      const { saveTemplate } = await import('../src/variants/run.js')
      await saveTemplate(app.features.library, 'src-one', tpl('http://127.0.0.1:9/'))
      const post = () =>
        fetch(`${base}/api/variants/recordings/src-one/run`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ values: [{ v: 'a' }] }) }).then((r) => r.status)
      const statuses = await Promise.all([post(), post(), post()])
      expect(statuses.filter((s) => s === 202).length).toBe(1)
      await fetch(`${base}/api/variants/recordings/src-one`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    } finally {
      await app.close?.()
    }
  }, 60_000)
})

describe('values files and CSV', () => {
  it('refuses a symlinked file and a symlinked folder that leave the allowed folder, 51 rows, and a huge cell', async () => {
    const { readValuesFile } = await import('../src/variants/tools.js')
    const { parseCsvValues } = await import('../src/variants/values.js')
    const { symlink, writeFile, mkdir } = await import('node:fs/promises')
    const path = await import('node:path')
    const root = await tempDir('formrec-audit2-root-')
    const outside = await tempDir('formrec-audit2-out-')
    await writeFile(path.join(outside, 'v.csv'), 'v\nsecretish\n')
    await symlink(path.join(outside, 'v.csv'), path.join(root, 'link.csv'))
    await symlink(outside, path.join(root, 'dir'))
    await mkdir(path.join(root, 'ok'))
    await expect(readValuesFile(path.join(root, 'link.csv'), [root])).rejects.toThrow()
    await expect(readValuesFile(path.join(root, 'dir', 'v.csv'), [root])).rejects.toThrow()
    await expect(readValuesFile(path.join(outside, 'v.csv'), [root])).rejects.toThrow()
    expect(() => parseCsvValues(`v\n${Array.from({ length: 51 }, (_, i) => `r${i}`).join('\n')}\n`)).toThrow(/at most 50/)
    expect(parseCsvValues('﻿v\n"=1+1"\n')[0]).toEqual({ v: '=1+1' })
    const w = parse({ formrec: 1, title: 'T', summary: '', variables: [{ name: 'v' }], steps: [{ id: 'a', title: '{{v}}', say: '' }] })
    expect(() => substitute(w, { v: 'x'.repeat(100_000) })).toThrow()
  })
})

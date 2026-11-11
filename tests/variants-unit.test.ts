/**
 * Variables and value sets without a browser: what substitution refuses (a secret field, a line break in a title, a
 * value too long, an undeclared name, an address that leaves the site, a value that looks like another variable), what
 * it keeps (the source untouched, private values out of the public ones), and the JSON and CSV value sets.
 */
import { describe, expect, it } from 'vitest'
import { parseWalkthrough, type Walkthrough } from '../src/model/walkthrough.js'
import { substitute, VALUE_MAX, VariantError, withDefaults } from '../src/variants/substitute.js'
import { parseCsvValues, parseJsonValues, parseValues, valuesFrom } from '../src/variants/values.js'
import { checkSets, recordVariants } from '../src/variants/run.js'
import { Library } from '../src/store/library.js'
import { tempDir } from './helpers.js'

function parse(input: unknown): Walkthrough {
  const r = parseWalkthrough(input)
  if (!r.ok) throw new Error(r.errors.join('\n'))
  return r.walkthrough
}

const base = (extra: Record<string, unknown> = {}, steps?: unknown[]) =>
  parse({
    formrec: 1,
    title: 'Order for {{name}}',
    summary: 'A tour for {{name}}',
    baseUrl: 'http://127.0.0.1:9',
    variables: [{ name: 'name', default: 'Ada' }, { name: 'note', default: 'n0', private: true }],
    steps: steps ?? [
      { id: 'open', title: 'Hello {{name}}', say: 'Welcome {{name}}.\nSecond line.', action: { kind: 'goto', url: '/u/{{name}}' } },
      { id: 'type', title: 'Type', action: { kind: 'fill', target: { label: 'Name {{name}}' }, value: '{{name}}' } },
    ],
    ...extra,
  })

describe('substitution', () => {
  it('puts the values in titles, words, typed values, addresses and target text, on a copy', () => {
    const walk = base()
    const frozen = JSON.stringify(walk)
    const out = substitute(walk, { name: 'Grace' })
    expect(JSON.stringify(walk)).toBe(frozen)
    expect(out.walkthrough.title).toBe('Order for Grace')
    expect(out.walkthrough.summary).toBe('A tour for Grace')
    expect(out.walkthrough.steps[0]!.title).toBe('Hello Grace')
    expect(out.walkthrough.steps[0]!.say).toBe('Welcome Grace.\nSecond line.')
    expect(out.walkthrough.steps[0]!.action).toMatchObject({ kind: 'goto', url: '/u/Grace' })
    expect(out.walkthrough.steps[1]!.action).toMatchObject({ kind: 'fill', value: 'Grace', target: { label: 'Name Grace' } })
    expect(out.walkthrough.variables).toBeUndefined()
    expect(out.publicValues).toEqual({ name: 'Grace' })
    expect(out.values.get('note')).toBe('n0')
  })

  it('uses defaults and tolerates spaces inside the braces', () => {
    expect(withDefaults(base()).title).toBe('Order for Ada')
    const w = base({ title: 'Hi {{ name }}' })
    expect(substitute(w, { name: 'X' }).walkthrough.title).toBe('Hi X')
  })

  it('never expands a value again', () => {
    const out = substitute(base(), { name: '{{note}}' })
    expect(out.walkthrough.title).toBe('Order for {{note}}')
  })

  it('refuses what is not declared, has no value, is too long or holds a control character', () => {
    expect(() => substitute(base(), { who: 'x' })).toThrow(/not a variable/)
    expect(() => substitute(base({ variables: [{ name: 'name' }, { name: 'note', default: '' }] }), {})).toThrow(/no value and no default/)
    expect(() => substitute(base(), { name: 'x'.repeat(VALUE_MAX + 1) })).toThrow(/longer than/)
    expect(() => substitute(base(), { name: 'a\u0000b' })).toThrow(/control character/)
    expect(() => substitute(base(), { name: { a: 1 } as unknown as string })).toThrow(VariantError)
    expect(() => substitute(parse({ formrec: 1, title: 't', variables: [{ name: 'a', default: 'x' }], steps: [{ id: 's', title: '{{b}}' }] }), {})).toThrow(/does not declare/)
  })

  it('refuses a line break where the string is one line, but not in words or typed text', () => {
    expect(() => substitute(base(), { name: 'a\nb' })).toThrow(/line break/)
    const text = base({ title: 'T' }, [{ id: 's', title: 'S', say: 'x {{name}}', action: { kind: 'type', text: '{{name}}' } }])
    const out = substitute(text, { name: 'a\nb' })
    expect(out.walkthrough.steps[0]!.say).toBe('x a\nb')
  })

  it('keeps the format limits after the values are in', () => {
    expect(() => substitute(base({ title: '{{name}}' }), { name: 'x'.repeat(250) })).toThrow(/not valid/)
    const long = base({ title: 'T' }, [{ id: 's', title: '{{name}}' }])
    expect(() => substitute(long, { name: 'y'.repeat(200) })).toThrow(/not valid/)
  })

  it('refuses a variable in a secret or sign-in field', () => {
    const raw = {
      formrec: 1,
      title: 't',
      variables: [{ name: 'a', default: 'x' }],
      steps: [{ id: 's', title: 's' }],
    }
    // The format itself refuses a brace in a secret name; substitution refuses it too, for a walkthrough built around the parser.
    expect(parseWalkthrough({ ...raw, steps: [{ id: 's', title: 's', action: { kind: 'fill', target: { label: 'P' }, secret: '{{a}}' } }] }).ok).toBe(false)
    const built = parse(raw)
    const withSecret = { ...built, steps: [{ ...built.steps[0]!, action: { kind: 'fill', target: { label: 'P' }, secret: 'X{{a}}' } }] } as unknown as Walkthrough
    expect(() => substitute(withSecret, {})).toThrow(/secret or sign-in/)
    const withHeader = { ...built, auth: { headers: { 'X-Token': { secret: '{{a}}' } } } } as unknown as Walkthrough
    expect(() => substitute(withHeader, {})).toThrow(/secret or sign-in/)
    const withState = { ...built, auth: { state: 'a-{{a}}' } } as unknown as Walkthrough
    expect(() => substitute(withState, {})).toThrow(/secret or sign-in/)
  })

  it('keeps addresses on http and https and a templated relative address on the base site', () => {
    const w = (url: string) => base({}, [{ id: 'go', title: 'Go', action: { kind: 'goto', url } }])
    expect(() => substitute(w('{{name}}'), { name: 'javascript:alert(1)' })).toThrow(/http and https/)
    expect(() => substitute(w('{{name}}'), { name: 'file:///etc/passwd' })).toThrow(/http and https/)
    expect(() => substitute(w('{{name}}'), { name: '//evil.example/x' })).toThrow(/not the walkthrough's site/)
    expect(() => substitute(w('{{name}}'), { name: 'https://evil.example/' })).toThrow(/not the walkthrough's site/)
    expect(substitute(w('/p/{{name}}'), { name: 'ok' }).walkthrough.steps[0]!.action).toMatchObject({ url: '/p/ok' })
    // An address the author wrote in full is the author's choice.
    expect(substitute(w('https://other.example/{{name}}'), { name: 'a' }).walkthrough.steps[0]!.action).toMatchObject({ url: 'https://other.example/a' })
  })

  it('leaves private values out of the public ones', () => {
    const out = substitute(base(), { name: 'Z', note: 'secret-ish' })
    expect(out.publicValues).toEqual({ name: 'Z' })
    expect(JSON.stringify(out.publicValues)).not.toContain('secret-ish')
  })
})

describe('value sets', () => {
  it('reads JSON in either shape', () => {
    expect(parseJsonValues('[{"name":"A"},{"values":{"name":"B","n":3,"ok":true}}]')).toEqual([{ name: 'A' }, { name: 'B', n: '3', ok: 'true' }])
    expect(parseJsonValues('{"variants":[{"name":"C"}]}')).toEqual([{ name: 'C' }])
    expect(() => parseJsonValues('{"name":"x"}')).toThrow(/array/)
    expect(() => parseJsonValues('[1]')).toThrow(/object/)
    expect(() => parseJsonValues('[{"name":{"a":1}}]')).toThrow(/text, a number/)
    expect(() => parseJsonValues('nope')).toThrow(/not valid JSON/)
  })

  it('reads CSV with quotes, commas, line breaks, a BOM and empty cells', () => {
    const csv = '﻿name,note\r\nAda,"has, a comma"\r\n"Q ""x"" y","two\nlines"\r\n\r\nLin,\r\n'
    expect(parseCsvValues(csv)).toEqual([{ name: 'Ada', note: 'has, a comma' }, { name: 'Q "x" y', note: 'two\nlines' }, { name: 'Lin' }])
    expect(() => parseCsvValues('name,note\nA')).toThrow(/cells/)
    expect(() => parseCsvValues('name,name\nA,B')).toThrow(/twice/)
    expect(() => parseCsvValues('na me\nA')).toThrow(/not a variable name/)
    expect(() => parseCsvValues('name\n"open')).toThrow(/never closes/)
    expect(() => parseCsvValues('')).toThrow(/empty/)
  })

  it('picks the format from the text and caps a call at 50 variants', () => {
    expect(parseValues('[{"name":"A"}]')).toHaveLength(1)
    expect(parseValues('name\nA\nB')).toHaveLength(2)
    const rows = Array.from({ length: 51 }, (_, i) => `v${i}`).join('\n')
    expect(() => parseValues(`name\n${rows}`)).toThrow(/at most 50/)
    expect(() => valuesFrom(Array.from({ length: 51 }, () => ({ name: 'x' })))).toThrow(/at most 50/)
    expect(valuesFrom(Array.from({ length: 50 }, () => ({ name: 'x' })))).toHaveLength(50)
    expect(() => valuesFrom(7)).toThrow(/array/)
  })
})

describe('checking a run before it starts', () => {
  it('names the variant that is wrong and records nothing', async () => {
    const walk = base()
    expect(() => checkSets(walk, [{ name: 'A' }, { name: 'a\nb' }])).toThrow(/variant 2: .*line break/)
    expect(() => checkSets(parse({ formrec: 1, title: 't', steps: [{ id: 's', title: 's' }] }), [{}])).toThrow(/declares no variables/)
    const library = new Library(await tempDir())
    let calls = 0
    await expect(recordVariants(walk, [{ name: 'A' }, { name: 'a\nb' }], { library, record: async () => { calls += 1; throw new Error('should not run') } })).rejects.toThrow(/variant 2/)
    expect(calls).toBe(0)
    expect(await library.list()).toEqual([])
  })

  it('reports a variant that fails and records the next; a cancel before a start skips the rest', async () => {
    const library = new Library(await tempDir())
    const walk = base()
    let n = 0
    const record: typeof import('../src/runner/headless.js').recordWalkthrough = async (w) => {
      n += 1
      if (n === 2) throw new Error('the page fell over')
      return library.save({ formrec: 1, id: `v${n}`, title: w.title, summary: '', source: 'agent', createdAt: new Date().toISOString(), durationMs: 1, chapters: [] })
    }
    const done = await recordVariants(walk, [{ name: 'A' }, { name: 'B' }, { name: 'C' }], { library, sourceId: 'src', record })
    expect(done.results.map((r) => r.ok)).toEqual([true, false, true])
    expect(done.results[1]!.error).toBe('the page fell over')
    expect((await library.get('v3'))!.variantOf).toEqual({ id: 'src', values: { name: 'C' } })
    const stop = new AbortController()
    const cancelled = await recordVariants(walk, [{ name: 'A' }, { name: 'B' }], { library, record, signal: stop.signal, onProgress: (p) => { if (p.state === 'done') stop.abort() } })
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.results).toHaveLength(1)
  })
})

import { describe, expect, it } from 'vitest'
import { parseWalkthrough } from '../src/model/walkthrough.js'
import { walk } from './helpers.js'

describe('parseWalkthrough', () => {
  it('accepts a minimal walkthrough and fills defaults', () => {
    const result = parseWalkthrough(walk())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.walkthrough.viewport).toEqual({ width: 1280, height: 800 })
    expect(result.walkthrough.steps[0]?.code).toEqual([])
    expect(result.walkthrough.summary).toBe('')
  })

  it('accepts every action kind', () => {
    const t = { selector: '#x' }
    const steps = [
      { kind: 'goto', url: '/' },
      { kind: 'click', target: t },
      { kind: 'hover', target: { role: 'button', name: 'Go' } },
      { kind: 'fill', target: { text: 'Name' }, value: 'Ada' },
      { kind: 'press', key: 'Enter' },
      { kind: 'scroll', target: t },
      { kind: 'wait', ms: 10 },
    ].map((action, i) => ({ id: `s${i}`, title: 'x', action }))
    expect(parseWalkthrough(walk({ steps })).ok).toBe(true)
  })

  it('rejects duplicate step ids', () => {
    const result = parseWalkthrough(walk({ steps: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] }))
    expect(result).toEqual({ ok: false, errors: ['steps.1.id: duplicate step id a'] })
  })

  it('rejects a target with nothing to find', () => {
    const result = parseWalkthrough(walk({ steps: [{ id: 'a', title: 'A', action: { kind: 'click', target: {} } }] }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.join()).toContain('a target needs a selector, a text or a role')
  })

  it('rejects an endLine without a line or before it', () => {
    for (const code of [[{ path: 'a', endLine: 3 }], [{ path: 'a', line: 5, endLine: 3 }]]) {
      expect(parseWalkthrough(walk({ steps: [{ id: 'a', title: 'A', code }] })).ok).toBe(false)
    }
  })

  it('rejects bad ids, versions and empty steps', () => {
    expect(parseWalkthrough(walk({ steps: [{ id: 'Bad Id', title: 'A' }] })).ok).toBe(false)
    expect(parseWalkthrough(walk({ formrec: 2 })).ok).toBe(false)
    expect(parseWalkthrough(walk({ steps: [] })).ok).toBe(false)
    expect(parseWalkthrough('nope')).toMatchObject({ ok: false, errors: [expect.stringContaining('(root)')] })
  })
})

/**
 * The pure maths behind keystrokes on screen (shared/keycast-math.ts): what a press becomes, and above all what it never
 * becomes. A plain character is a count, never a label; a shortcut or a named key is a label; repeats merge; windows
 * show one key at a time.
 */
import { describe, expect, it } from 'vitest'
import { activeKey, cleanPrefs, collapseKeys, DEFAULT_PREFS, isShortcutLabel, keyWindows, pressLabel, typedLabel } from '../shared/keycast-math.js'

describe('pressLabel', () => {
  it.each([
    ['Control+K', 'Ctrl+K'],
    ['ControlOrMeta+Shift+P', 'Ctrl+Shift+P'],
    ['Meta+Alt+ArrowDown', 'Alt+Meta+Down'],
    ['Enter', 'Enter'],
    ['Tab', 'Tab'],
    ['Shift+Tab', 'Shift+Tab'],
    ['Escape', 'Esc'],
    ['PageDown', 'Page Down'],
    ['F5', 'F5'],
    ['Control+a', 'Ctrl+A'],
    ['Control++', 'Ctrl++'],
    ['Alt+Space', 'Alt+Space'],
  ])('%s shows as %s', (key, label) => {
    expect(pressLabel(key)).toEqual({ kind: 'key', label })
  })

  it.each(['a', 'Z', '7', '@', 'Shift+a', 'Shift+1', ' ', 'Space', '+'])('the plain character %j is a count, never a label', (key) => {
    expect(pressLabel(key, 2)).toEqual({ kind: 'typed', count: 2 })
  })

  it('repeats a named key as x N', () => {
    expect(pressLabel('Tab', 3)).toEqual({ kind: 'key', label: 'Tab x3' })
  })

  it('counts typed characters in code points and says it in words', () => {
    expect(typedLabel(1)).toBe('typed 1 character')
    expect(typedLabel(12)).toBe('typed 12 characters')
  })
})

describe('collapseKeys', () => {
  it('merges the same key pressed again soon, and only that', () => {
    const out = collapseKeys([
      { atMs: 100, label: 'Tab' }, { atMs: 400, label: 'Tab' }, { atMs: 700, label: 'Tab' },
      { atMs: 2000, label: 'Tab' }, { atMs: 2100, label: 'Enter' },
    ])
    expect(out).toEqual([{ atMs: 100, label: 'Tab x3' }, { atMs: 2000, label: 'Tab' }, { atMs: 2100, label: 'Enter' }])
  })

  it('never merges counts of typing and does not change its input', () => {
    const input = [{ atMs: 0, label: 'typed 3 characters' }, { atMs: 100, label: 'typed 3 characters' }]
    const copy = JSON.stringify(input)
    expect(collapseKeys(input)).toHaveLength(2)
    expect(JSON.stringify(input)).toBe(copy)
  })
})

describe('windows', () => {
  const windows = keyWindows([{ atMs: 1000, label: 'Ctrl+K' }, { atMs: 1500, label: 'Enter' }, { atMs: 5000, label: 'Esc' }], 1500)
  it('each key shows for the time, or until the next key', () => {
    expect(windows.map((w) => [w.startMs, w.endMs])).toEqual([[1000, 1500], [1500, 3000], [5000, 6500]])
  })
  it('finds the key showing at a time', () => {
    expect(activeKey(windows, 999)).toBeUndefined()
    expect(activeKey(windows, 1000)?.label).toBe('Ctrl+K')
    expect(activeKey(windows, 1499)?.label).toBe('Ctrl+K')
    expect(activeKey(windows, 1500)?.label).toBe('Enter')
    expect(activeKey(windows, 3000)).toBeUndefined()
    expect(activeKey(windows, 6499)?.label).toBe('Esc')
    expect(activeKey(windows, 6500)).toBeUndefined()
  })
})

describe('isShortcutLabel (what a browser may send)', () => {
  it.each(['Ctrl+K', 'Enter', 'Tab x3', 'Shift+Tab', 'Alt+Left', 'Meta+Shift+P', 'F12', 'Esc', 'Ctrl+Space', 'Ctrl+/'])('accepts %s', (label) => {
    expect(isShortcutLabel(label)).toBe(true)
  })
  it.each(['a', 'A', 'Shift+A', 'Space', '7', 'typed 5 characters', 'hunter2', 'Ctrl+hunter2', '', 'Ctrl+', 'Shift+7'])('refuses %j', (label) => {
    expect(isShortcutLabel(label)).toBe(false)
  })
})

describe('prefs', () => {
  it('fall back to the defaults and are bounded', () => {
    expect(cleanPrefs(undefined)).toEqual(DEFAULT_PREFS)
    expect(cleanPrefs({ position: 'middle', size: 9, showMs: 10, on: 'yes' })).toEqual({ ...DEFAULT_PREFS, showMs: 400 })
    expect(cleanPrefs({ position: 'top-left', size: 5, showMs: 99999, on: false })).toEqual({ on: false, position: 'top-left', size: 5, showMs: 6000 })
  })
})

/** The client logic behind the Bug report panel and the avatar layer, in node (no DOM). */
import { describe, expect, it } from 'vitest'
import { counts, deviceLine, markAt, rows, type BugReport } from '../web/src/bugreport-logic.js'
import { avatarReady, levelAt, mouthShape } from '../web/src/avatar-logic.js'

const report: BugReport = {
  version: 1, source: 'extension', startedAt: 0, device: { browser: 'Chrome 131', platform: 'Windows', viewport: { width: 800, height: 600 }, online: false }, page: {},
  console: [
    { atMs: 3000, level: 'warn', source: 'console', text: 'w' },
    { atMs: 1000, level: 'error', source: 'exception', text: 'Uncaught X', url: 'https://a/b.js', line: 4 },
    { atMs: 2000, level: 'log', source: 'console', text: 'l' },
  ],
  network: [{ atMs: 1000, kind: 'fetch', method: 'GET', url: 'https://a/api', status: 0, error: 'Failed to fetch' }],
  navigations: [{ atMs: 0, url: 'https://a/' }], truncated: false,
}

describe('bug report panel logic', () => {
  it('lists problems in time order, errors first at the same moment, and everything on request', () => {
    expect(rows(report).map((r) => r.kind)).toEqual(['error', 'request', 'warn'])
    expect(rows(report)[0]!.detail).toBe('uncaught exception https://a/b.js:4')
    expect(rows(report)[1]!.detail).toBe('failed: Failed to fetch (fetch)')
    expect(rows(report, 'all').map((r) => r.kind)).toEqual(['nav', 'error', 'request', 'info', 'warn'])
    expect(counts(report)).toEqual({ errors: 1, warnings: 1, failed: 1 })
  })
  it('places marks and describes the device', () => {
    expect(markAt(1500, 6000)).toBe(25)
    expect(markAt(9000, 6000)).toBe(100)
    expect(markAt(10, 0)).toBe(0)
    expect(deviceLine(report.device)).toBe('Chrome 131 on Windows, viewport 800x600, offline')
    expect(deviceLine({})).toBe('No device details')
  })
})

describe('avatar logic', () => {
  it('reads the level at a moment and shapes the mouth', () => {
    const a = { fps: 10, levels: '0123' }
    expect([0, 100, 250, 399, 400, -5].map((ms) => levelAt(a, ms))).toEqual([0, 1, 2, 3, 0, 0])
    expect(mouthShape(0).ry).toBeLessThan(mouthShape(3).ry)
    expect(mouthShape(9)).toEqual(mouthShape(3))
    const avatar = { on: true, fps: 25, levels: '01', voiceAt: 't1', at: 't1' }
    expect(avatarReady({ avatar, voice: { at: 't1' } })).toBe(true)
    expect(avatarReady({ avatar, voice: { at: 't2' } })).toBe(false)
    expect(avatarReady({ avatar: { ...avatar, on: false }, voice: { at: 't1' } })).toBe(false)
  })
})

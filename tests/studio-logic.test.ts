/** The studio's browser-free decisions (web/src/studio-logic.ts, web/src/studio-settings.ts). */
import { describe, expect, it } from 'vitest'
import {
  DESKTOP_ACTIONS, DESKTOP_COMMANDS, cameraConstraints, displayOptions, fitSize, inRanges, keepMarks, layoutFor, layoutInfo, LAYOUTS, QUALITY, regionPixels, sessionMode, SHORTCUTS, skipTo, timeCheck, timerText,
} from '../web/src/studio-logic.js'
import { cleanSettings, DEFAULTS, TWO_HOURS } from '../web/src/studio-settings.js'

describe('layouts', () => {
  it('records each layout as the session mode the recording format knows', () => {
    expect(LAYOUTS.map((l) => [l.layout, sessionMode(l.layout)])).toEqual([
      ['screen-camera', 'screen'], ['screen', 'screen'], ['camera', 'camera'], ['audio', 'audio'], ['meeting', 'screen'], ['presentation', 'screen'], ['canvas', 'screen'],
    ])
    expect(layoutInfo('meeting')).toMatchObject({ system: true, mic: true, camera: false })
    expect(layoutInfo('screen').camera).toBe(false)
    expect(layoutFor('screen')).toBe('screen-camera')
    expect(layoutFor('meeting')).toBe('meeting')
    expect(layoutFor('nonsense')).toBe('screen-camera')
  })
})

describe('capture options', () => {
  it('asks getDisplayMedia for the right surface, this tab, and the computer sound', () => {
    expect(displayOptions('window', '1080p', false)).toMatchObject({ video: { displaySurface: 'window', width: { ideal: 1920 } }, audio: false, preferCurrentTab: false, selfBrowserSurface: 'exclude', surfaceSwitching: 'include', systemAudio: 'exclude' })
    expect(displayOptions('current-tab', '720p', true)).toMatchObject({ video: { displaySurface: 'browser', height: { ideal: 720 } }, preferCurrentTab: true, selfBrowserSurface: 'include', systemAudio: 'include' })
    expect((displayOptions('current-tab', '720p', true) as any).audio).toMatchObject({ echoCancellation: false })
    expect(displayOptions('monitor', '2160p', false)).toMatchObject({ video: { displaySurface: 'monitor', width: { ideal: 3840 } }, monitorTypeSurfaces: 'include' })
    expect(cameraConstraints('1440p', 'cam1')).toMatchObject({ width: { ideal: 2560 }, deviceId: { exact: 'cam1' } })
    expect(QUALITY['2160p'].videoBits).toBeGreaterThan(QUALITY['720p'].videoBits)
  })

  it('crops a region inside the source, at least 251 px a side, and fits it to the preset', () => {
    expect(regionPixels({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, 1920, 1080)).toEqual({ sx: 480, sy: 270, sw: 960, sh: 540 })
    expect(regionPixels({ x: 0.99, y: 0.99, width: 0.01, height: 0.01 }, 1920, 1080)).toEqual({ sx: 1670, sy: 830, sw: 250, sh: 250 })
    expect(regionPixels({ x: 0, y: 0, width: 1, height: 1 }, 200, 100)).toEqual({ sx: 0, sy: 0, sw: 200, sh: 100 })
    expect(fitSize(3840, 2160, '1080p')).toEqual({ width: 1920, height: 1080 })
    expect(fitSize(800, 600, '1080p')).toEqual({ width: 800, height: 600 })
  })
})

describe('the clock', () => {
  it('stops at the limit, checks in every two hours, and shows what is left', () => {
    expect(timeCheck(1000, 0, TWO_HOURS, 0)).toBe('none')
    expect(timeCheck(TWO_HOURS, 0, TWO_HOURS, 0)).toBe('check-in')
    expect(timeCheck(TWO_HOURS + 5, 0, TWO_HOURS, TWO_HOURS)).toBe('none')
    expect(timeCheck(5 * 60_000, 5 * 60_000, TWO_HOURS, 0)).toBe('limit')
    expect(timeCheck(TWO_HOURS, 0, 0, 0)).toBe('none')
    expect(timerText(65_000, 0)).toBe('1:05')
    expect(timerText(65_000, 5 * 60_000)).toBe('-3:55')
    expect(timerText(3_725_000, 0)).toBe('1:02:05')
  })
})

describe('Live Rewind and the camera ranges', () => {
  it('skips trimmed ranges in playback and drops marks after the cut', () => {
    const trims = [{ atMs: 5000, lengthMs: 2000 }]
    expect(skipTo(4999, trims)).toBeUndefined()
    expect(skipTo(5000, trims)).toBe(7000)
    expect(skipTo(6900, trims)).toBe(7000)
    expect(skipTo(7000, trims)).toBeUndefined()
    expect(inRanges(1500, [{ atMs: 1000, lengthMs: 1000 }])).toBe(true)
    expect(inRanges(2000, [{ atMs: 1000, lengthMs: 1000 }])).toBe(false)
    expect(keepMarks([{ atMs: 1000 }, { atMs: 8000 }, { atMs: 9500 }], 10_000, 2000).map((m) => m.atMs)).toEqual([1000])
  })
})

describe('studio settings and shortcuts', () => {
  it('keeps only well-formed settings', () => {
    expect(cleanSettings(null)).toEqual(DEFAULTS)
    expect(cleanSettings({ countdownS: 99, limitMin: 15, checkInMs: 0, quality: '8k', hideControls: true, micId: 'm' })).toMatchObject({ countdownS: DEFAULTS.countdownS, limitMin: 15, checkInMs: 0, quality: '1080p', hideControls: true, micId: 'm' })
    expect(cleanSettings({ checkInMs: 5 }).checkInMs).toBe(TWO_HOURS)
  })

  it('gives every studio command a distinct alt+shift shortcut', () => {
    const keys = SHORTCUTS.map((s) => s.shortcut)
    expect(new Set(keys).size).toBe(keys.length)
    for (const k of keys) expect(k).toMatch(/^alt\+shift\+[a-z]$/)
    expect(SHORTCUTS.map((s) => s.id)).toContain('studio.screenshot')
  })

  it('maps every desktop control action to a registered studio command', () => {
    const ids = new Set<string>([...SHORTCUTS, ...DESKTOP_COMMANDS].map((c) => c.id))
    expect(Object.keys(DESKTOP_ACTIONS).sort()).toEqual(['cancel', 'pause', 'restart', 'resume', 'start', 'start-stop', 'stop', 'toggle-pause'])
    for (const id of Object.values(DESKTOP_ACTIONS)) expect(ids.has(id), id).toBe(true)
    for (const id of ['studio.start', 'studio.stop', 'studio.start-stop', 'studio.pause', 'studio.resume', 'studio.toggle-pause', 'studio.restart', 'studio.cancel']) expect(ids.has(id), id).toBe(true)
  })
})

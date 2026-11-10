/**
 * FormRec's own display picker, the logic part (web/src/desktop-display.ts): the lists from the desktop shell and from
 * the browser's Window Management API, how a display is shown, and how a captured screen is matched to the display the
 * person chose. The picker panel in a real browser is tested in tests/desktop-native-panels.test.ts.
 */
import { describe, expect, it } from 'vitest'
import {
  browserDisplays, capturedCandidates, describeDisplay, describePlace, displayId, findDisplay, judgeCapture, shellDisplays, withChosenDisplay,
} from '../web/src/desktop-display.js'

const shell = shellDisplays([
  { id: '0,0,3840x2160', name: 'Built-in Retina Display', x: 0, y: 0, width: 3840, height: 2160, scale: 2, primary: true },
  { name: 'DELL U2723QE', x: 1920, y: -400, width: 2560, height: 1440, scale: 1, primary: false },
  { name: 'Portrait', x: -1080, y: 0, width: 1080, height: 1920, scale: 1, primary: false },
])

describe('the displays the picker lists', () => {
  it('keeps what the shell says: names, positions, sizes, scale, and the main one', () => {
    expect(shell).toHaveLength(3)
    expect(shell[1]).toMatchObject({ id: '1920,-400,2560x1440', index: 1, name: 'DELL U2723QE', x: 1920, y: -400, width: 2560, height: 1440 })
    expect(shell.map((d) => d.primary)).toEqual([true, false, false])
  })

  it('drops entries that are not displays', () => {
    expect(shellDisplays(null)).toEqual([])
    expect(shellDisplays([{ name: 'x', width: 0, height: 10 }, { width: 10, height: 10 }, 7, null])).toEqual([])
  })

  it('reads the Window Management API: CSS pixels times the pixel ratio', () => {
    const list = browserDisplays([
      { label: 'Built-in display', left: 0, top: 0, width: 1512, height: 982, devicePixelRatio: 2, isPrimary: true },
      { left: 1512, top: 0, width: 1920, height: 1080, devicePixelRatio: 1 },
    ])
    expect(list[0]).toMatchObject({ name: 'Built-in display', width: 3024, height: 1964, scale: 2, primary: true, id: displayId(0, 0, 3024, 1964) })
    expect(list[1]).toMatchObject({ name: 'Display 2', x: 1512, width: 1920 })
  })

  it('describes a display as the person sees it', () => {
    expect(describeDisplay(shell[0]!)).toBe('Built-in Retina Display, 1920 x 1080 (main)')
    expect(describePlace(shell[1]!)).toBe('at 1920, -400')
    expect(describePlace(shell[0]!)).toBe('at 0, 0, 2x')
  })

  it('finds a display by id, or by the name older settings hold', () => {
    expect(findDisplay(shell, '1920,-400,2560x1440')?.name).toBe('DELL U2723QE')
    expect(findDisplay(shell, 'Portrait')?.index).toBe(2)
    expect(findDisplay(shell, null)).toBeUndefined()
    expect(findDisplay(shell, 'gone')).toBeUndefined()
  })
})

describe('is the capture the chosen display', () => {
  const [retina, dell, portrait] = shell as [typeof shell[0], typeof shell[0], typeof shell[0]]

  it('matches by size and aspect even when the quality preset scaled the picture', () => {
    expect(judgeCapture(dell, { width: 2560, height: 1440, displaySurface: 'monitor' }, shell).kind).toBe('ambiguous')
    expect(judgeCapture(portrait, { width: 1080, height: 1920, displaySurface: 'monitor' }, shell).kind).toBe('match')
    const scaled = judgeCapture(portrait, { width: 607, height: 1080 }, shell)
    expect(scaled.kind).toBe('match')
    expect(scaled.say).toBe('Capturing Portrait.')
  })

  it('says when it is another display', () => {
    const v = judgeCapture(portrait, { width: 1920, height: 1080, displaySurface: 'monitor' }, shell)
    expect(v.kind).toBe('other')
    expect(v.say).toContain('not Portrait')
    expect(judgeCapture(retina, { width: 100, height: 700 }, shell).say).toContain('none of your displays')
  })

  it('cannot tell two displays of one shape apart, and says so instead of guessing', () => {
    const twins = shellDisplays([
      { name: 'Left', x: 0, y: 0, width: 1920, height: 1080 },
      { name: 'Right', x: 1920, y: 0, width: 1920, height: 1080 },
    ])
    const v = judgeCapture(twins[1]!, { width: 1920, height: 1080, displaySurface: 'monitor' }, twins)
    expect(v.kind).toBe('ambiguous')
    expect(v.candidates).toHaveLength(2)
    expect(capturedCandidates({ width: 1920, height: 1080 }, twins)).toHaveLength(2)
  })

  it('a window or a tab is not a screen, and a size it does not report is unknown', () => {
    expect(judgeCapture(dell, { width: 800, height: 600, displaySurface: 'window' }, shell).kind).toBe('not-a-screen')
    expect(judgeCapture(dell, {}, shell).kind).toBe('unknown')
  })
})

describe('getDisplayMedia options with a chosen display', () => {
  const asked = { video: { displaySurface: 'monitor', frameRate: { ideal: 30 } }, monitorTypeSurfaces: 'exclude', preferCurrentTab: false }

  it('asks for monitors only when a display is chosen and the target is a monitor', () => {
    const out = withChosenDisplay(asked, shell[0])
    expect(out.monitorTypeSurfaces).toBe('include')
    expect((out.video as Record<string, unknown>).displaySurface).toBe('monitor')
    expect((out.video as Record<string, unknown>).frameRate).toEqual({ ideal: 30 })
    expect(asked.monitorTypeSurfaces).toBe('exclude')
  })

  it('leaves a window or tab target, and no choice, as the studio asked', () => {
    const win = { video: { displaySurface: 'window' }, monitorTypeSurfaces: 'exclude' }
    expect(withChosenDisplay(win, shell[0])).toBe(win)
    expect(withChosenDisplay(asked, undefined)).toBe(asked)
  })
})

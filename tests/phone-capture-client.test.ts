/**
 * The studio's Phone panel as data, and the phone page's "Send a video from this phone" (issue #7), in Node: which
 * sources are offered and why one cannot be used, the notes for what is missing, and the upload's order of calls.
 */
import { describe, expect, it } from 'vitest'
import { clockText, IOS_TOUCH_NOTE, missingNotes, sourceOptions, stillOffered, touchNote, type ServerSources, type ShellView } from '../web/src/phone-capture-logic.js'
import { SEND_CHUNK, sendVideo, titleOf, type Poster } from '../web/src/phone-send.js'

const server = (over: Partial<ServerSources> = {}): ServerSources => ({
  platform: 'darwin', adb: { found: true, howTo: '' }, ffmpeg: true, scrcpy: '3.3.1', android: [], simulators: [], airplay: [], ...over,
})
const mac: ShellView = { desktop: true, mac: true, devices: [] }

describe('the sources the Phone panel offers', () => {
  it('lists an iPhone on USB first, then Android, simulators, the AirPlay mirror and a phone recording', () => {
    const list = sourceOptions(server({
      android: [{ serial: 'R58M', state: 'device', link: 'usb', name: 'SM G973F' }, { serial: 'emulator-5554', state: 'device', link: 'emulator', name: 'sdk gphone64' }],
      simulators: [{ udid: 'B1EF7B37-C466-47B6-AD70-6C4A270406FD', name: 'iPhone 17', runtime: 'iOS 26.4' }],
      airplay: [{ id: 77, owner: 'AirPlayUIAgent', width: 786, height: 1704 }],
    }), { ...mac, devices: [{ id: 'abc-123', name: 'Ana\'s iPhone', model: 'iOS Device' }] })
    expect(list.map((o) => [o.kind, o.label, o.blocked])).toEqual([
      ['ios-usb', 'Phone (Ana\'s iPhone)', ''],
      ['android', 'Phone (SM G973F)', ''],
      ['android', 'Phone (sdk gphone64)', ''],
      ['simulator', 'Simulator (iPhone 17)', ''],
      ['airplay', 'AirPlay mirror', ''],
      ['file', 'A phone recording', ''],
    ])
    expect(list[0]!.source).toEqual({ kind: 'ios-usb', name: 'Ana\'s iPhone' })
    expect(list[1]!.source).toEqual({ kind: 'android', serial: 'R58M' })
    expect(list[2]!.detail).toContain('emulator')
    expect(list[4]!.source).toEqual({ kind: 'airplay', window: 77 })
  })

  it('says what to do for a phone that cannot be recorded yet', () => {
    const list = sourceOptions(server({ ffmpeg: false, android: [{ serial: 'A', state: 'unauthorized', link: 'usb', name: 'A' }, { serial: 'B', state: 'device', link: 'wifi', name: 'B' }] }), mac)
    expect(list[0]!.blocked).toContain('Allow USB debugging')
    expect(list[1]!.blocked).toContain('FFmpeg')
    expect(stillOffered(list, 'android:A')).toBeUndefined()
    expect(stillOffered(list, 'file')).toBe('file')
    expect(stillOffered(list, 'gone')).toBeUndefined()
  })

  it('notes what is missing on each system', () => {
    expect(missingNotes(server({ platform: 'win32', adb: { found: false, howTo: 'Install it.' } }), { desktop: true, mac: false, devices: [] })).toEqual([
      expect.stringContaining('needs a Mac'), 'Android: Install it.',
    ])
    const browser = missingNotes(server(), { desktop: false, mac: true, devices: [] })
    expect(browser[0]).toContain('FormRec app')
    expect(browser.some((l) => l.includes('USB debugging'))).toBe(true)
    expect(browser.some((l) => l.includes('Screen Mirroring'))).toBe(true)
    expect(missingNotes(server(), { ...mac, error: 'no access' })[0]).toBe('iPhone over USB: no access')
  })

  it('says how touches show', () => {
    const [ios, android, sim] = sourceOptions(server({ android: [{ serial: 'A', state: 'device', link: 'usb', name: 'A' }], simulators: [{ udid: 'B1EF7B37-C466-47B6-AD70-6C4A270406FD', name: 'S', runtime: 'iOS 26' }] }), { ...mac, devices: [{ id: 'x', name: 'P', model: '' }] })
    expect(touchNote(ios, true)).toBe(IOS_TOUCH_NOTE)
    expect(touchNote(android, true)).toContain('put back')
    expect(touchNote(android, false)).toContain('not shown')
    expect(touchNote(sim, true)).toContain('Simulator')
    expect(touchNote(undefined, true)).toBe('')
    expect(clockText(61_400)).toBe('1:01')
  })
})

describe('sending a video from the phone', () => {
  it('creates an upload, sends it in order and completes it', async () => {
    const calls: string[] = []
    const send: Poster = async (path, body) => {
      calls.push(`${path} ${body instanceof Blob ? body.size : body ?? ''}`)
      if (path.endsWith('/uploads')) return { status: 201, body: { id: 'n1' } }
      if (path.includes('/chunks')) return { status: 200, body: { accepted: true } }
      return { status: 200, body: { id: 'rec-1', title: 'ScreenRecording 1' } }
    }
    const file = Object.assign(new Blob([new Uint8Array(SEND_CHUNK + 10)]), { name: 'ScreenRecording 1.MOV' })
    const seen: number[] = []
    const rec = await sendVideo(file, (f) => seen.push(f), send)
    expect(rec).toEqual({ id: 'rec-1', title: 'ScreenRecording 1' })
    expect(calls).toEqual([
      '/phone/api/native/uploads {"mode":"screen","source":"other","title":"ScreenRecording 1"}',
      `/phone/api/native/uploads/n1/chunks?seq=0 ${SEND_CHUNK}`,
      '/phone/api/native/uploads/n1/chunks?seq=1 10',
      '/phone/api/native/uploads/n1/complete {"title":"ScreenRecording 1"}',
    ])
    expect(seen.at(-1)).toBe(1)
  })

  it('discards the upload when the computer refuses a part, and says why', async () => {
    const calls: string[] = []
    const send: Poster = async (path) => {
      calls.push(path)
      if (path.endsWith('/uploads')) return { status: 201, body: { id: 'n2' } }
      if (path.includes('/chunks')) return { status: 415, body: { error: 'the first chunk must start an MP4 file (ftyp box)' } }
      return { status: 200, body: {} }
    }
    await expect(sendVideo(Object.assign(new Blob(['text']), { name: 'a.txt' }), () => undefined, send)).rejects.toThrow(/ftyp/)
    expect(calls.at(-1)).toBe('/phone/api/native/uploads/n2/discard')
  })

  it('titles a video by its file name', () => {
    expect(titleOf('RPReplay_Final1700000000.MP4')).toBe('RPReplay_Final1700000000')
    expect(titleOf('')).toBe('Phone recording')
  })
})

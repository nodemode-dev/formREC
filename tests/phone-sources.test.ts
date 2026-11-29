/**
 * Phone capture sources (issue #7): what adb, simctl and the window list say, parsed; where adb is looked for; and
 * the adb commands for show taps and the clean status bar, applied and put back through a recording runner.
 */
import { describe, expect, it } from 'vitest'
import { adbCandidates, adbHowTo, linkOf, parseAdbDevices, parseAirPlayWindows, parseSimctl, runtimeName } from '../src/features/phone/discover.js'
import { AdbHelpers, demoModeOff, demoModeOn, readShowTouches, settingValue, writeShowTouches } from '../src/features/phone/adb.js'

describe('adb devices -l', () => {
  const out = [
    '* daemon not running; starting now at tcp:5037',
    '* daemon started successfully',
    'List of devices attached',
    'R58M123ABC             device usb:1-1 product:beyond1lteeea model:SM_G973F device:beyond1 transport_id:1',
    'emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:2',
    '192.168.1.20:5555      device product:panther model:Pixel_7 device:panther transport_id:3',
    'adb-2A111FDH20009Y-abcDEF._adb-tls-connect._tcp\tdevice product:husky model:Pixel_8_Pro device:husky transport_id:5',
    '0123456789ABCDEF       unauthorized usb:1-2 transport_id:4',
    'ZY22ABC                offline',
    'XYZ                    no permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html]',
    '',
  ].join('\r\n')

  it('lists every device with its state, link and model', () => {
    const list = parseAdbDevices(out)
    expect(list.map((d) => [d.serial, d.state, d.link, d.name])).toEqual([
      ['R58M123ABC', 'device', 'usb', 'SM G973F'],
      ['emulator-5554', 'device', 'emulator', 'sdk gphone64 arm64'],
      ['192.168.1.20:5555', 'device', 'wifi', 'Pixel 7'],
      ['adb-2A111FDH20009Y-abcDEF._adb-tls-connect._tcp', 'device', 'wifi', 'Pixel 8 Pro'],
      ['0123456789ABCDEF', 'unauthorized', 'usb', '0123456789ABCDEF'],
      ['ZY22ABC', 'offline', 'usb', 'ZY22ABC'],
      ['XYZ', 'no permissions', 'usb', 'XYZ'],
    ])
  })

  it('answers nothing for an empty list or noise', () => {
    expect(parseAdbDevices('List of devices attached\n\n')).toEqual([])
    expect(parseAdbDevices('adb: command not found')).toEqual([])
  })

  it('tells a wireless device from a USB one by its serial', () => {
    expect(linkOf('10.0.0.5:37099')).toBe('wifi')
    expect(linkOf('emulator-5556')).toBe('emulator')
    expect(linkOf('HT7A1B2C3')).toBe('usb')
  })
})

describe('simctl list devices booted -j', () => {
  it('keeps the booted, available simulators with their runtime', () => {
    const json = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-4': [
          { udid: 'B1EF7B37-C466-47B6-AD70-6C4A270406FD', name: 'iPhone 17', state: 'Booted', isAvailable: true },
          { udid: '11111111-2222-3333-4444-555555555555', name: 'iPhone Air', state: 'Shutdown', isAvailable: true },
        ],
        'com.apple.CoreSimulator.SimRuntime.watchOS-12-0': [{ udid: 'AAAAAAAA-2222-3333-4444-555555555555', name: 'Watch', state: 'Booted', isAvailable: false }],
      },
    })
    expect(parseSimctl(json)).toEqual([{ udid: 'B1EF7B37-C466-47B6-AD70-6C4A270406FD', name: 'iPhone 17', runtime: 'iOS 26.4' }])
  })

  it('refuses what is not its output', () => {
    expect(parseSimctl('')).toEqual([])
    expect(parseSimctl('{"devices": 3}')).toEqual([])
    expect(parseSimctl(JSON.stringify({ devices: { x: [{ udid: '../../etc', name: 'n', state: 'Booted' }] } }))).toEqual([])
  })

  it('names runtimes', () => {
    expect(runtimeName('com.apple.CoreSimulator.SimRuntime.iOS-18-2')).toBe('iOS 18.2')
    expect(runtimeName('odd')).toBe('odd')
  })
})

describe('the AirPlay mirror window', () => {
  const screens = [{ x: 0, y: 0, width: 1512, height: 982, scale: 2 }, { x: 1512, y: -200, width: 1920, height: 1080, scale: 1 }]

  it('is found by its owner and cropped in the pixels of its display', () => {
    const text = JSON.stringify({
      windows: [
        { id: 77, owner: 'AirPlayUIAgent', bounds: { X: 600, Y: 100, Width: 393, Height: 852 } },
        { id: 78, owner: 'AirPlay Receiver', bounds: { X: 1612, Y: 150, Width: 400, Height: 800 } },
        { id: 79, owner: 'Terminal', bounds: { X: 0, Y: 0, Width: 800, Height: 600 } },
        { id: 80, owner: 'AirPlayUIAgent', bounds: { X: 10, Y: 10, Width: 20, Height: 20 } },
      ],
      screens,
    })
    const found = parseAirPlayWindows(text)
    expect(found.map((w) => w.id)).toEqual([77, 78])
    expect(found[0]).toMatchObject({ screen: 0, crop: { x: 1200, y: 200, width: 786, height: 1704 } })
    // The second display sits right of the main one; in AppKit its frame starts at y -200, so its top in Quartz is 102.
    expect(found[1]).toMatchObject({ screen: 1, crop: { x: 100, y: 48, width: 400, height: 800 } })
  })

  it('clamps a window that runs past its display and keeps sizes even', () => {
    const text = JSON.stringify({ windows: [{ id: 1, owner: 'AirPlayUIAgent', bounds: { X: 1300, Y: 700, Width: 301, Height: 401 } }], screens: [screens[0]] })
    const [w] = parseAirPlayWindows(text)
    expect(w!.crop).toEqual({ x: 2600, y: 1400, width: 424, height: 564 })
  })

  it('answers nothing for bad input', () => {
    expect(parseAirPlayWindows('nope')).toEqual([])
    expect(parseAirPlayWindows(JSON.stringify({ windows: [], screens: [] }))).toEqual([])
  })
})

describe('finding adb', () => {
  it('looks on the PATH, in the SDK variables and the usual folders, never bundled', () => {
    const mac = adbCandidates({ PATH: '/usr/bin:/opt/x', ANDROID_HOME: '/sdk' }, 'darwin', '/Users/u')
    expect(mac).toEqual(['/usr/bin/adb', '/opt/x/adb', '/sdk/platform-tools/adb', '/Users/u/Library/Android/sdk/platform-tools/adb', '/opt/homebrew/bin/adb', '/usr/local/bin/adb'])
    const win = adbCandidates({ Path: 'C:\\tools', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', 'C:\\Users\\u')
    expect(win).toEqual(['C:\\tools\\adb.exe', 'C:\\Users\\u\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe'])
    expect(adbCandidates({ FORMREC_ADB: '/x/adb', PATH: '' }, 'linux', '/home/u')[0]).toBe('/x/adb')
  })

  it('says how to install it on each system', () => {
    expect(adbHowTo('darwin')).toContain('android-platform-tools')
    expect(adbHowTo('win32')).toContain('Platform-Tools')
    expect(adbHowTo('linux')).toContain('apt install adb')
  })
})

describe('show taps and the clean status bar', () => {
  it('are exact adb commands', () => {
    expect(readShowTouches('S1')).toEqual(['-s', 'S1', 'shell', 'settings', 'get', 'system', 'show_touches'])
    expect(writeShowTouches('S1', '1')).toEqual(['-s', 'S1', 'shell', 'settings', 'put', 'system', 'show_touches', '1'])
    expect(writeShowTouches('S1', 'null')).toEqual(['-s', 'S1', 'shell', 'settings', 'delete', 'system', 'show_touches'])
    const on = demoModeOn('S1')
    expect(on[0]).toEqual(['-s', 'S1', 'shell', 'settings', 'put', 'global', 'sysui_demo_allowed', '1'])
    expect(on[2]).toEqual(['-s', 'S1', 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'clock', '-e', 'hhmm', '0941'])
    expect(demoModeOff('S1', '0')).toEqual([
      ['-s', 'S1', 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'exit'],
      ['-s', 'S1', 'shell', 'settings', 'put', 'global', 'sysui_demo_allowed', '0'],
    ])
    expect(settingValue('1\n')).toBe('1')
    expect(settingValue('null')).toBe('null')
    expect(settingValue('Exception occurred while executing')).toBe('null')
  })

  it('are put back as they were after the take, once', async () => {
    const ran: string[] = []
    const answers: Record<string, string> = { 'settings get system show_touches': '0\n', 'settings get global sysui_demo_allowed': 'null\n' }
    const helpers = new AdbHelpers(async () => '/sdk/adb', async (_cmd, args) => {
      const line = args.slice(3).join(' ')
      ran.push(line)
      return answers[line] ?? ''
    })
    expect(await helpers.apply('S1', { showTaps: true, demoMode: true })).toEqual([])
    expect(helpers.holding()).toEqual(['S1'])
    expect(ran).toContain('settings put system show_touches 1')
    expect(ran.filter((l) => l.includes('com.android.systemui.demo')).length).toBe(6)
    ran.length = 0
    await helpers.restore('S1')
    await helpers.restore('S1')
    expect(ran).toEqual(['settings put system show_touches 0', 'am broadcast -a com.android.systemui.demo -e command exit', 'settings delete global sysui_demo_allowed'])
    expect(helpers.holding()).toEqual([])
  })

  it('report a device that refuses and leave nothing to restore for it', async () => {
    const helpers = new AdbHelpers(async () => '/sdk/adb', async () => { throw new Error('device unauthorized') })
    const problems = await helpers.apply('S2', { showTaps: true, demoMode: false })
    expect(problems).toEqual(['show taps: device unauthorized'])
    const none = new AdbHelpers(async () => undefined)
    expect(await none.apply('S3', { showTaps: true, demoMode: true })).toEqual(['adb is not installed'])
  })
})

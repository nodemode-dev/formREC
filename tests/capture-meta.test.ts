/** What a take writes about its capture (web/src/capture-meta.ts) and the microphone presets (web/src/voice-master.ts). */
import { describe, expect, it } from 'vitest'
import { captureTrack, checkForJson, deliveredNote, jsonDb, trackSettings } from '../web/src/capture-meta.js'
import { cleanSound, micConstraints, SOUND_DEFAULTS } from '../web/src/voice-master.js'
import { levelCheck } from '../web/src/levels.js'

const requested = { quality: '1080p', width: 1920, height: 1080 }

describe('track settings', () => {
  it('keeps the known keys of plain types and drops the rest, device ids included', () => {
    expect(trackSettings({
      sampleRate: 48_000, channelCount: 1, sampleSize: 24, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      latency: 0.0106666666, deviceId: 'abc', groupId: 'def', width: 'wide', facingMode: 'user',
    })).toEqual({ sampleRate: 48_000, channelCount: 1, sampleSize: 24, echoCancellation: false, noiseSuppression: false, autoGainControl: false, latency: 0.011, facingMode: 'user' })
  })

  it('reads a track through getSettings', () => {
    const track = { label: 'Built-in microphone', getSettings: () => ({ sampleRate: 48_000, echoCancellation: false, deviceId: 'x' }) as MediaTrackSettings }
    expect(captureTrack('mic', track)).toEqual({ kind: 'mic', label: 'Built-in microphone', settings: { sampleRate: 48_000, echoCancellation: false } })
  })
})

describe('the delivered size', () => {
  it('says when the camera delivers less than the preset', () => {
    expect(deliveredNote('camera', requested, { width: 1280, height: 720 })).toBe('The camera delivers 1280 x 720, less than 1080p asks for (1920 x 1080).')
    expect(deliveredNote('camera', requested, { width: 1920, height: 1080 })).toBeUndefined()
    expect(deliveredNote('camera', requested, { width: 1080, height: 1920 })).toBeUndefined()
    expect(deliveredNote('screen', requested, { width: 1440, height: 900 })).toMatch(/^The screen delivers/)
    expect(deliveredNote('mic', requested, { width: 1, height: 1 })).toBeUndefined()
    expect(deliveredNote('camera', requested, {})).toBeUndefined()
  })
})

describe('levels for JSON', () => {
  it('rounds dBFS and writes silence as null', () => {
    expect(jsonDb(-12.345)).toBe(-12.3)
    expect(jsonDb(-Infinity)).toBeNull()
    expect(checkForJson(levelCheck([0]))).toEqual({ peakDb: null, maxDb: null, clips: 0, advice: 'silent', byDb: 0 })
  })
})

describe('microphone presets', () => {
  const dsp = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }

  it('turns every browser DSP off for voice master and asks for mono 48 kHz 24-bit', () => {
    expect(micConstraints('voice-master', dsp, 'mic-1')).toEqual({
      echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      channelCount: { ideal: 1 }, sampleRate: { ideal: 48_000 }, sampleSize: { ideal: 24 }, deviceId: { exact: 'mic-1' },
    })
  })

  it('opens the standard microphone with the Effects switches, echo cancellation included', () => {
    expect(micConstraints('standard', { ...dsp, echoCancellation: false })).toEqual({ echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 })
    expect(micConstraints('standard', dsp).echoCancellation).toBe(true)
  })

  it('keeps only well-formed stored choices', () => {
    expect(cleanSound({ preset: 'voice-master', roomTone: false })).toEqual({ preset: 'voice-master', roomTone: false })
    expect(cleanSound({ preset: 'studio', roomTone: 'yes' })).toEqual(SOUND_DEFAULTS)
    expect(cleanSound(null)).toEqual(SOUND_DEFAULTS)
  })
})

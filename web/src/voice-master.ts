/**
 * The capture presets for the microphone. "Standard" is what a quick share wants: the browser's echo cancellation,
 * noise suppression and gain as Effects sets them, the Effects chain, an Opus track. "Voice master" is what voice
 * training, on-camera explainers and walkthroughs that will be mixed later want: every browser DSP off, no Web Audio
 * chain, mono at 48 kHz, a lossless 24-bit WAV beside the Opus track and room tone first. The choice is kept on this
 * computer (localStorage formrec.sound). Pure apart from the store; tests/voice-master.test.ts covers it.
 */

export type SoundPreset = 'standard' | 'voice-master'

export interface SoundSettings {
  preset: SoundPreset
  /** Voice master only: hold the first ROOM_TONE_MS quiet so the take starts with the room alone. */
  roomTone: boolean
}

export const ROOM_TONE_MS = 8000
export const MASTER_RATE = 48_000
export const MASTER_BITS = 24
export const MASTER_FILE = 'master-host-mic.wav'

export const PRESET_LABEL: Record<SoundPreset, string> = {
  standard: 'Standard (Opus, Effects apply)',
  'voice-master': 'Voice master (lossless WAV, no processing)',
}

const KEY = 'formrec.sound'
export const SOUND_DEFAULTS: SoundSettings = { preset: 'standard', roomTone: true }

/** The browser's three processing switches, as Effects keeps them. */
export interface Dsp { echoCancellation: boolean; noiseSuppression: boolean; autoGainControl: boolean }

/** getUserMedia's audio constraints for a preset. Voice master turns every switch off whatever Effects says. */
export function micConstraints(preset: SoundPreset, dsp: Dsp, micId?: string): MediaTrackConstraints {
  const device = micId ? { deviceId: { exact: micId } } : {}
  if (preset === 'voice-master') {
    return {
      echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      channelCount: { ideal: 1 }, sampleRate: { ideal: MASTER_RATE }, sampleSize: { ideal: MASTER_BITS }, ...device,
    }
  }
  return { echoCancellation: dsp.echoCancellation, noiseSuppression: dsp.noiseSuppression, autoGainControl: dsp.autoGainControl, channelCount: 1, ...device }
}

/** Only well-formed values survive. */
export function cleanSound(raw: unknown): SoundSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    preset: r['preset'] === 'voice-master' ? 'voice-master' : 'standard',
    roomTone: typeof r['roomTone'] === 'boolean' ? r['roomTone'] : SOUND_DEFAULTS.roomTone,
  }
}

export function loadSound(): SoundSettings {
  try {
    return cleanSound(JSON.parse(localStorage.getItem(KEY) ?? '{}'))
  } catch {
    return { ...SOUND_DEFAULTS }
  }
}

export function saveSound(change: Partial<SoundSettings>): SoundSettings {
  const next = cleanSound({ ...loadSound(), ...change })
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Not kept on this computer.
  }
  return next
}

/**
 * The studio's choices kept on this computer (localStorage, formrec.studio): countdown, time limit, the two-hour
 * check-in, whether the controls hide while recording, the default quality, the last camera and microphone (R1-26),
 * and the speaker notes. Reads never throw; a refused store gives the defaults. The Settings section "Recording
 * extras" (web/src/features/studio.ts) edits them.
 */
import type { Quality } from './studio-logic.js'

export interface StudioSettings {
  countdownS: number
  limitMin: number
  checkInMs: number
  hideControls: boolean
  quality: Quality
  cameraId: string
  micId: string
  notes: string
  promptSpeed: number
}

const KEY = 'formrec.studio'
export const TWO_HOURS = 2 * 60 * 60 * 1000
export const DEFAULTS: StudioSettings = { countdownS: 3, limitMin: 0, checkInMs: TWO_HOURS, hideControls: false, quality: '1080p', cameraId: '', micId: '', notes: '', promptSpeed: 2 }
const QUALITIES: Quality[] = ['720p', '1080p', '1440p', '2160p']

/** Only well-formed values survive; anything else is the default. */
export function cleanSettings(raw: unknown): StudioSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const num = (v: unknown, min: number, max: number, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : d)
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : '')
  return {
    countdownS: num(r['countdownS'], 0, 10, DEFAULTS.countdownS),
    limitMin: num(r['limitMin'], 0, 24 * 60, DEFAULTS.limitMin),
    checkInMs: r['checkInMs'] === 0 ? 0 : num(r['checkInMs'], 1000, 24 * 3_600_000, DEFAULTS.checkInMs),
    hideControls: r['hideControls'] === true,
    quality: QUALITIES.includes(r['quality'] as Quality) ? (r['quality'] as Quality) : DEFAULTS.quality,
    cameraId: str(r['cameraId'], 300),
    micId: str(r['micId'], 300),
    notes: str(r['notes'], 20_000),
    promptSpeed: num(r['promptSpeed'], 0, 10, DEFAULTS.promptSpeed),
  }
}

export function loadSettings(): StudioSettings {
  try {
    return cleanSettings(JSON.parse(localStorage.getItem(KEY) ?? '{}'))
  } catch {
    return { ...DEFAULTS }
  }
}

export function saveSettings(change: Partial<StudioSettings>): StudioSettings {
  const next = cleanSettings({ ...loadSettings(), ...change })
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Not kept on this computer.
  }
  return next
}

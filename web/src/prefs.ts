/** Choices kept on this computer (localStorage, the formrec. prefix). Reads never throw: a refused store gives the default. */
export type StudioMode = 'screen' | 'camera' | 'audio'

const DEFAULT_MODE = 'formrec.defaultMode'

export function defaultMode(): StudioMode {
  try {
    const stored = localStorage.getItem(DEFAULT_MODE)
    if (stored === 'screen' || stored === 'camera' || stored === 'audio') return stored
  } catch {
    // Storage refused.
  }
  return 'screen'
}

export function setDefaultMode(mode: StudioMode): void {
  try {
    localStorage.setItem(DEFAULT_MODE, mode)
  } catch {
    // Not saved on this computer.
  }
}

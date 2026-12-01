/**
 * Add to Home Screen guidance for the phone page. A browser installs a web app in its own way: Safari on iPhone and
 * iPad has no install prompt (Share, then Add to Home Screen); Chrome on Android offers one (beforeinstallprompt) or
 * the menu's Install app. This module only decides which words fit the phone in hand; it has no DOM, so the tests run
 * it in Node.
 */

export type InstallPlatform = 'ios' | 'android' | 'other'

export interface InstallGuide {
  platform: InstallPlatform
  /** The web app is already open from the home screen: nothing to show. */
  installed: boolean
  title: string
  steps: string[]
}

export function platformOf(userAgent: string, maxTouchPoints = 0): InstallPlatform {
  if (/iPhone|iPad|iPod/.test(userAgent)) return 'ios'
  // iPadOS 13 and later report a Mac in desktop mode; a touch screen gives it away.
  if (/Macintosh/.test(userAgent) && maxTouchPoints > 1) return 'ios'
  if (/Android/.test(userAgent)) return 'android'
  return 'other'
}

export function installGuide(userAgent: string, maxTouchPoints: number, standalone: boolean): InstallGuide {
  const platform = platformOf(userAgent, maxTouchPoints)
  if (standalone) return { platform, installed: true, title: 'Installed', steps: [] }
  if (platform === 'ios') {
    return {
      platform, installed: false, title: 'Add FormREC to your Home Screen',
      steps: [
        'Open this page in Safari (other iPhone browsers cannot add it).',
        'Tap the Share button at the bottom of the screen.',
        'Scroll down and tap Add to Home Screen, then Add.',
        'Open FormREC from your Home Screen: it starts at once and keeps recordings safe while the connection drops.',
      ],
    }
  }
  if (platform === 'android') {
    return {
      platform, installed: false, title: 'Install FormREC on this phone',
      steps: [
        'Tap Install below, or open the browser menu (three dots) and tap Install app (or Add to Home screen).',
        'Confirm. FormREC appears with your other apps.',
        'Open it from there: it starts at once and keeps recordings safe while the connection drops.',
      ],
    }
  }
  return {
    platform, installed: false, title: 'Add FormREC to your home screen',
    steps: ['Use your browser menu: Install app or Add to Home screen.'],
  }
}

export interface PhoneFeatureFlags { wakeLock: boolean; orientationLock: boolean; mediaSession: boolean; backgroundSync: boolean }

/** What this browser offers the recorder; the page uses what is there and skips the rest without a word. */
export function featureFlags(env: { wakeLock?: unknown; orientation?: { lock?: unknown }; mediaSession?: unknown; serviceWorker?: unknown; syncManager?: boolean }): PhoneFeatureFlags {
  return {
    wakeLock: Boolean(env.wakeLock),
    orientationLock: typeof env.orientation?.lock === 'function',
    mediaSession: Boolean(env.mediaSession),
    backgroundSync: Boolean(env.serviceWorker && env.syncManager),
  }
}

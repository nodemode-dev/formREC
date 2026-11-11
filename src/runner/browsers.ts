/**
 * Which recorder browsers Playwright has downloaded, without launching one. Headless recording needs
 * chromium-headless-shell; headed recording (and `formrec login`, where a person signs in) needs the full chromium.
 * The desktop app's Help > Install the Recorder Browser must install both (see docs/parity/runner.md).
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

export interface RecorderBrowsers {
  headless: boolean
  headed: boolean
  root: string
}

export function browsersRoot(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') return env.PLAYWRIGHT_BROWSERS_PATH
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Caches', 'ms-playwright')
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'ms-playwright')
  return path.join(env.XDG_CACHE_HOME ?? path.join(home, '.cache'), 'ms-playwright')
}

export function recorderBrowsers(env: NodeJS.ProcessEnv = process.env): RecorderBrowsers {
  const root = browsersRoot(env)
  try {
    const require = createRequire(import.meta.url)
    const list = JSON.parse(readFileSync(path.join(path.dirname(require.resolve('playwright-core/package.json')), 'browsers.json'), 'utf8')) as {
      browsers: { name: string; revision: string }[]
    }
    const rev = (name: string) => list.browsers.find((b) => b.name === name)?.revision
    const shell = rev('chromium-headless-shell')
    const full = rev('chromium')
    return {
      root,
      headless: shell !== undefined && existsSync(path.join(root, `chromium_headless_shell-${shell}`)),
      headed: full !== undefined && existsSync(path.join(root, `chromium-${full}`)),
    }
  } catch {
    return { root, headless: false, headed: false }
  }
}

/** A launch error with what to do, when the browser it needed is not there. */
export function launchHelp(error: Error, headed: boolean): Error {
  if (!/Executable doesn't exist|browserType\.launch/i.test(error.message)) return error
  const which = headed ? 'chromium' : 'chromium-headless-shell'
  return new Error(
    `the recorder browser (${which}) is not installed: in the desktop app choose Help > Install the Recorder Browser, or run npx playwright install ${which}`,
  )
}

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { afterAll } from 'vitest'

/** Every folder tempDir made in this test file, removed when the file's tests are done. */
const made: string[] = []
afterAll(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)))
})

/** A fresh folder under the system temp folder, removed after this test file's last test. */
export async function tempDir(prefix = 'formrec-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  made.push(dir)
  return dir
}

/** A small git repo with two source files, committed. */
export async function fixtureRepo(): Promise<{ root: string; commit: string }> {
  const root = await tempDir('formrec-repo-')
  await mkdir(path.join(root, 'src'), { recursive: true })
  await writeFile(
    path.join(root, 'src', 'app.ts'),
    ['import { save } from "./store"', '', '// calls handleSave', 'export function handleSave(name: string) {', '  return save(name)', '}', ''].join('\n'),
  )
  await writeFile(path.join(root, 'src', 'store.ts'), 'export const save = (n: string) => n\n')
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-q', '-m', 'fixture')
  return { root, commit: git('rev-parse', 'HEAD') }
}

export function walk(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    formrec: 1,
    title: 'Tour',
    steps: [{ id: 'one', title: 'One', say: 'Hello there' }],
    ...overrides,
  }
}

/**
 * The window key test apps are given (tests/setup-window.ts gives it to every app, loopback fetch and page by default),
 * the header the window sends it in, and NO_WINDOW for a request that must not be the window's.
 */
export { NO_WINDOW, TEST_WINDOW } from './window-fixture.js'
import { TEST_WINDOW } from './window-fixture.js'
import { pageKeyOf, WindowKey } from '../src/server/window-key.js'
export const WINDOW_HEADERS: Readonly<Record<string, string>> = { 'x-formrec-window': TEST_WINDOW }

/** For a test that builds the bare server (createServer): the key the window holds, as createApp gives it. */
export const testWindow = (): WindowKey => new WindowKey(TEST_WINDOW)

/** A browser context whose pages hold the window key, as the window does once it traded its address's claim code. */
export async function holdWindowKey(context: { addInitScript(script: (keys: { key: string; page: string }) => void, arg: { key: string; page: string }): Promise<void> }): Promise<void> {
  await context.addInitScript((keys) => {
    sessionStorage.setItem('formrec.windowKey', keys.key)
    sessionStorage.setItem('formrec.pageKey', keys.page)
  }, { key: TEST_WINDOW, page: pageKeyOf(TEST_WINDOW) })
}

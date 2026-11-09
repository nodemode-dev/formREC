import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

export async function tempDir(prefix = 'formrec-'): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix))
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

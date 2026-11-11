/**
 * The desktop shell checked for every target (setup/check_targets): `cargo check` and `cargo clippy --all-targets
 * -D warnings` for Linux, Windows (x86_64-pc-windows-msvc) and macOS (aarch64 and x86_64), so the cfg(target_os) code
 * of src-tauri/ that Linux never compiles keeps compiling warning-free. Skips with its reason when cargo, clang or a
 * target's standard library is missing (rustup target add <triple>). Several minutes and some GB of CARGO_TARGET_DIR
 * on a first run; set CARGO_TARGET_DIR to a folder that persists.
 */
import { execFile, execFileSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const script = path.resolve('setup', 'check_targets')
const TARGETS = ['x86_64-unknown-linux-gnu', 'x86_64-pc-windows-msvc', 'aarch64-apple-darwin', 'x86_64-apple-darwin']

function tryRun(program: string, args: string[]): string | undefined {
  try {
    return execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return undefined
  }
}

function reasonToSkip(): string {
  if (process.platform !== 'linux') return 'Linux only (the foreign targets are checked from Linux)'
  if (!tryRun('cargo', ['--version'])) return 'cargo is not installed'
  if (!tryRun('clang', ['--version'])) return 'clang is not installed (the macOS build scripts need it)'
  const installed = tryRun('rustup', ['target', 'list', '--installed'])
  if (installed === undefined) return 'rustup is not installed'
  const missing = TARGETS.filter((t) => !installed.split('\n').includes(t))
  return missing.length ? `Rust targets not installed: ${missing.join(', ')} (rustup target add ${missing.join(' ')})` : ''
}

const reason = reasonToSkip()
if (reason) console.warn(`desktop-targets: skipped, ${reason}`)

describe.skipIf(Boolean(reason))('the desktop shell on every target', () => {
  it('compiles and is clippy clean for Linux, Windows and both macOS targets', async () => {
    const result = await new Promise<{ code: number; output: string }>((resolve) => {
      execFile(script, [], { timeout: 1_700_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        const code = error ? ((error as NodeJS.ErrnoException & { code?: number }).code as number | undefined) ?? 1 : 0
        resolve({ code: typeof code === 'number' ? code : 1, output: `${stdout}${stderr}` })
      })
    })
    expect(result.output, result.output).not.toMatch(/^FAIL /m)
    for (const t of TARGETS) expect(result.output).toContain(`PASS  ${t}:`)
    expect(result.code).toBe(0)
  }, 1_800_000)

  it('lists the four targets', () => {
    expect(execFileSync(script, ['--list'], { encoding: 'utf8' }).trim().split('\n')).toEqual(TARGETS)
  })
})

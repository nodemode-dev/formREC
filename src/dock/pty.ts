import { createRequire } from 'node:module'

export interface PtyChild {
  readonly pid: number
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void }
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

export interface PtySpawnOptions {
  name: string
  cols: number
  rows: number
  cwd: string
  env: Record<string, string>
}

interface PtyModule {
  spawn(file: string, args: string[] | string, options: PtySpawnOptions): PtyChild
}

let loaded: { module?: PtyModule; reason?: string } | undefined

export function ptyModule(): { module?: PtyModule; reason?: string } {
  if (loaded) return loaded
  try {
    const require = createRequire(import.meta.url)
    loaded = { module: require('@lydell/node-pty') as PtyModule }
  } catch (error) {
    loaded = { reason: `Terminals need a later version of FormREC on this computer (${process.platform}-${process.arch}): ${(error as Error).message.split('\n')[0]}` }
  }
  return loaded
}

export function ptyMissing(): string | undefined {
  return ptyModule().reason
}

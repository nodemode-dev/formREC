import os from 'node:os'
import path from 'node:path'

export const DEFAULT_PORT = 8770

export interface Config {
  dataDir: string
  port: number
  host: '127.0.0.1'
}

/** Settings from FROOM_* variables. The server is loopback-only, always. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.FROOM_DATA ?? path.join(os.homedir(), 'froom'))
  const port = env.FROOM_PORT === undefined ? DEFAULT_PORT : Number(env.FROOM_PORT)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`FROOM_PORT must be a port number, got ${env.FROOM_PORT}`)
  }
  return { dataDir, port, host: '127.0.0.1' }
}

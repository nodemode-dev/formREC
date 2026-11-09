import os from 'node:os'
import path from 'node:path'

export const DEFAULT_PORT = 8770

export interface Config {
  dataDir: string
  port: number
  host: '127.0.0.1'
}

/** Settings from FORMREC_* variables. The server is loopback-only, always. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.FORMREC_DATA ?? path.join(os.homedir(), 'formrec'))
  const port = env.FORMREC_PORT === undefined ? DEFAULT_PORT : Number(env.FORMREC_PORT)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`FORMREC_PORT must be a port number, got ${env.FORMREC_PORT}`)
  }
  return { dataDir, port, host: '127.0.0.1' }
}

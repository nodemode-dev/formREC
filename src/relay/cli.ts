/**
 * `formrec relay [--port N] [--data DIR] [--public-url URL]` runs the relay; `formrec relay enroll [--data DIR]
 * [--role admin|creator|viewer] [--email ADDRESS]` makes a new single-use enrollment code (24 hours) for the same data
 * folder, whether or not the relay is running; the key it enrolls has that role (default creator) and acts as that person.
 * `formrec relay grants` lists the agents connected through OAuth (remote MCP) and `formrec relay revoke-grant <id>` ends one;
 * both work on the data folder, whether or not the relay is running.
 * Settings: FORMREC_RELAY_DATA (default ~/formrec-relay), PORT (default 8780), FORMREC_RELAY_URL (the public https
 * address), FORMREC_RELAY_SEAL_KEY (32 bytes base64: media sealed at rest), FORMREC_RELAY_TRUST_PROXY=1 (the last
 * X-Forwarded-For hop is the viewer's address).
 */
import os from 'node:os'
import path from 'node:path'
import type { Args } from '../args.js'
import { RelayAuth } from './auth.js'
import { OAuthStore } from './oauth-store.js'
import { startRelay } from './server.js'

export const RELAY_DEFAULT_PORT = 8780

function flag(args: Args, name: string): string | undefined {
  const v = args.flags[name]
  return typeof v === 'string' ? v : undefined
}

export function relayDataDir(args: Args, env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(flag(args, 'data') ?? env['FORMREC_RELAY_DATA'] ?? path.join(os.homedir(), 'formrec-relay'))
}

export async function runRelay(args: Args, print: (value: string) => void): Promise<void> {
  const dataDir = relayDataDir(args)
  if (args.positional[0] === 'enroll') {
    const role = flag(args, 'role')
    if (role !== undefined && role !== 'admin' && role !== 'creator' && role !== 'viewer') throw new Error('--role must be admin, creator or viewer')
    const { code, expiresAt } = await new RelayAuth(dataDir).newEnrollment({ role, email: flag(args, 'email') })
    print(`enrollment code ${code} (single use, expires ${expiresAt}${role ? `, ${role} key` : ''})`)
    return
  }
  if (args.positional[0] === 'grants') {
    const grants = await new OAuthStore(dataDir).grants()
    print(grants.length === 0 ? 'no agents are connected' : grants.map((g) => `${g.grantId}  ${g.clientName}  ${g.email}  ${g.scope.join(' ')}  since ${g.createdAt.slice(0, 10)}`).join('\n'))
    return
  }
  if (args.positional[0] === 'revoke-grant') {
    const id = args.positional[1]
    if (!id) throw new Error('usage: formrec relay revoke-grant <grant id> (formrec relay grants lists them)')
    print((await new OAuthStore(dataDir).revoke(id)) ? `revoked ${id}` : `no such connection ${id}`)
    return
  }
  const port = Number(flag(args, 'port') ?? process.env['PORT'] ?? RELAY_DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be a port number')
  const relay = await startRelay({
    dataDir,
    port,
    publicUrl: flag(args, 'public-url') ?? process.env['FORMREC_RELAY_URL'],
    sealKey: process.env['FORMREC_RELAY_SEAL_KEY'],
    trustProxy: process.env['FORMREC_RELAY_TRUST_PROXY'] === '1',
  })
  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    relay.close().finally(() => process.exit(0))
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

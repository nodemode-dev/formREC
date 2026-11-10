/**
 * What the phone feature's loopback route and MCP tool may read about the guest listener: its status (links) and
 * whether a pairing code is live. The guest listener registers itself here when it is made (src/guests/server.ts);
 * entries are keyed by data folder, so two apps in one process (tests) never see each other's.
 */
import path from 'node:path'
import type { Devices } from '../../guests/devices.js'
import type { GuestStatus } from '../../guests/server.js'

export interface PhoneHost {
  status(): GuestStatus
  devices: Devices
}

const hosts = new Map<string, PhoneHost>()

export function attachPhoneHost(dataDir: string, host: PhoneHost): void {
  hosts.set(path.resolve(dataDir), host)
}

export function phoneHost(dataDir: string): PhoneHost | undefined {
  return hosts.get(path.resolve(dataDir))
}

/** The phone page's links: the guest listener's links with /phone/ added. */
export function phoneLinks(status: GuestStatus): string[] {
  return status.enabled ? status.links.map((link) => new URL('/phone/', link).toString()) : []
}

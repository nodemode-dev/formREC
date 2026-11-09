/** Assemble the loopback server with the studio and the guest listener. */
import type http from 'node:http'
import { createServer, defaultWebDir } from './server/http.js'
import { studioRoutes } from './server/studio-routes.js'
import { Library } from './store/library.js'
import { Sessions } from './store/sessions.js'
import { Room } from './guests/room.js'
import { Devices } from './guests/devices.js'
import { GuestListener } from './guests/server.js'

export interface AppOptions {
  dataDir: string
  token: string
  codebase?: { root: string; repoUrl?: string }
  guestPort?: number
  guestHost?: string
  webDir?: string
  addresses?: () => string[]
  engine?: () => Promise<string>
}

export interface App {
  server: http.Server
  sessions: Sessions
  room: Room
  devices: Devices
  guests: GuestListener
  close(): Promise<void>
}

export function createApp(opts: AppOptions): App {
  const library = new Library(opts.dataDir)
  const sessions = new Sessions(library)
  const room = new Room()
  const devices = new Devices(opts.dataDir)
  const webDir = opts.webDir ?? defaultWebDir()
  const guests = new GuestListener(
    { sessions, room, devices, webDir },
    { dataDir: opts.dataDir, port: opts.guestPort, host: opts.guestHost, addresses: opts.addresses },
  )
  const server = createServer({
    library,
    token: opts.token,
    codebase: opts.codebase,
    webDir,
    routes: [studioRoutes({ sessions, room, devices, guests, codebase: opts.codebase, engine: opts.engine })],
  })
  return {
    server,
    sessions,
    room,
    devices,
    guests,
    async close() {
      await guests.stop()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

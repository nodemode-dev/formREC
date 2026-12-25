/** Assemble the loopback server with the studio and the guest listener. */
import type http from 'node:http'
import { createServer, defaultWebDir } from './server/http.js'
import { studioRoutes } from './server/studio-routes.js'
import { Library } from './store/library.js'
import { Sessions } from './store/sessions.js'
import { Room } from './guests/room.js'
import { Devices } from './guests/devices.js'
import { GuestListener } from './guests/server.js'
import { FEATURES, featureFile } from './features/index.js'
import type { AppHost, FeatureContext } from './features/types.js'
import { extensionGate } from './features/extension/gate.js'
import { mailGate } from './features/mail/index.js'
import { createMcpHttp } from './mcp/http.js'
import { buildServer, toolReport } from './mcp/server.js'
import type { ConsentCall } from './mcp/consent.js'
import { mcpToken } from './mcp/token.js'
import { playerLinkGate } from './server/player-link.js'
import { version } from './version.js'
import { createDock } from './dock/index.js'
import { localCaller, WindowBridge, windowRoutes } from './window/bridge.js'
import { newWindowKey, pageKeyOf, WindowKey, type WindowClaims } from './server/window-key.js'
import { tokenMatches } from './server/token.js'

export interface AppOptions {
  dataDir: string
  token: string
  codebase?: { root: string; repoUrl?: string }
  guestPort?: number
  guestHost?: string
  webDir?: string
  addresses?: () => string[]
  engine?: () => Promise<string>
  /** Lets the workspace switch be live: `formrec serve` gives it (src/serve.ts); without it a switch only remembers. */
  host?: AppHost
  /** The window key `formrec serve` made (src/server/window-key.ts); without it a fresh one nobody holds. */
  windowKey?: string
  /** The one-use codes of the printed address, traded for that key at POST /api/window/claim. */
  claims?: WindowClaims
}

export interface App {
  server: http.Server
  sessions: Sessions
  room: Room
  devices: Devices
  guests: GuestListener
  /** What every feature was given (src/features/types.ts). */
  features: FeatureContext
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
  let server: http.Server | undefined
  const host = opts.host
  const runKey = opts.windowKey ?? newWindowKey()
  const windowKey = new WindowKey(runKey)
  // The agent bridge to the open window (window/bridge.ts): its command registry, and live notices of agents' changes.
  // The window takes its events on the dock's consent stream, so the dock is given the bridge.
  const port = (): number | undefined => {
    const address = server?.address()
    return address && typeof address === 'object' ? address.port : undefined
  }
  const bridge = new WindowBridge()
  let toolTitles = (): ReadonlyMap<string, string> => new Map()
  const dock = createDock({ dataDir: opts.dataDir, port, codebase: opts.codebase, windows: bridge, window: windowKey, tools: () => toolTitles() })
  // Every caller of /mcp but an agent tab the dock started is an outside agent, asked per call (mcp/consent.ts). A
  // tab's token sits in a file or an environment, so a tab is asked too before a tool that may destroy or reach out.
  const outside = async (call: ConsentCall): Promise<boolean> => call.risky !== false || !dock.tabTokens().some((t) => tokenMatches(t, call.token))
  const consentGate = dock.consent.gate(outside)
  // What the app's own routes ask before an agent's change (server/http.ts `askedRoute`, the window's /api/window/run).
  const askAgent = dock.consent.gate(async () => true)
  const ctx: FeatureContext = {
    // A take that is still recording would be lost by a switch: the switch waits until it is saved or abandoned.
    host: host && {
      switchTo: (dir) => host.switchTo(dir),
      blocker: async () => {
        const live = (await sessions.list().catch(() => [])).some((t) => t.live)
        return live ? 'A recording is in progress. Stop it before switching workspaces.' : host.blocker?.()
      },
    },
    library,
    dataDir: opts.dataDir,
    token: opts.token,
    pageKey: pageKeyOf(runKey),
    events: library.events,
    port,
    now: () => new Date(),
    webDir,
    codebase: opts.codebase,
    window: windowKey,
    // The relay's bridge runs a remote agent's calls here: that agent is outside, always (features/relay/bridge.ts).
    consent: askAgent,
  }
  const origin = (): string[] => {
    const port = ctx.port()
    return port === undefined ? [] : [`http://127.0.0.1:${port}`, `http://localhost:${port}`]
  }
  const windowCaller = localCaller(bridge, askAgent)
  // The tools' names and titles, for the questions another process relays (dock/index.ts): built once, when first asked.
  let titles: ReadonlyMap<string, string> | undefined
  toolTitles = () => {
    if (!titles) {
      const listed = buildServer({ library, window: windowCaller }, version())
      titles = toolReport(listed).titles
      void listed.close().catch(() => undefined)
    }
    return titles
  }
  const mcp = createMcpHttp({
    build: () =>
      buildServer(
        {
          library,
          // No run token: buildServer gives each recording's link its own player key (mcp/player-links.ts).
          playerBase: async () => `${origin()[0] ?? 'http://127.0.0.1:8770'}/`,
          allowedRoots: opts.codebase ? [opts.codebase.root] : undefined,
          window: windowCaller,
        },
        version(),
        {},
        consentGate,
      ),
    // The MCP token and the agent tabs' own; never the run's token, which would skip the person's consent.
    tokens: async () => [await mcpToken(opts.dataDir), ...dock.tabTokens()],
    allowedOrigins: origin,
  })
  server = createServer({
    library,
    token: opts.token,
    agentToken: () => mcpToken(opts.dataDir),
    window: windowKey,
    askAgent,
    mcp: (req, res) => mcp.handle(req, res),
    codebase: opts.codebase,
    webDir,
    routes: [
      studioRoutes({ sessions, room, devices, guests, codebase: opts.codebase, engine: opts.engine }),
      ...FEATURES.flatMap((f) => (f.routes ? [f.routes(ctx)] : [])),
      dock.routes,
      windowRoutes(bridge, askAgent, windowKey, opts.claims),
    ],
    mediaFile: featureFile,
    gates: [playerLinkGate(library), extensionGate(ctx), mailGate()],
  })
  server.on('upgrade', (req, socket, head) => (dock.owns(req) ? dock.upgrade(req, socket, head) : socket.destroy()))
  // Features start once the server exists; one that fails to start is reported and left out, never fatal.
  const started = FEATURES.filter((f) => f.start).map((f) =>
    f.start!(ctx).catch((error: unknown) => process.stderr.write(`formrec: ${f.id} did not start: ${(error as Error).message}\n`)))
  return {
    server,
    sessions,
    room,
    devices,
    guests,
    features: ctx,
    async close() {
      await Promise.allSettled(started)
      await Promise.allSettled(FEATURES.filter((f) => f.stop).map((f) => f.stop!()))
      await mcp.close()
      dock.close()
      await guests.stop()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

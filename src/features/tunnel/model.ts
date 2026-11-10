/**
 * The tunnel's formats and the pure parts of its providers: the settings, the state file, the command lines and the
 * log lines that carry the public URL.
 *
 * Providers (vendor docs: see docs/parity/tunnel.md):
 * - quick: `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>`. cloudflared prints "Your quick Tunnel has
 *   been created! Visit it at ..." and the https://<name>.trycloudflare.com URL on the next line (cloudflared source,
 *   cmd/cloudflared/tunnel/quick_tunnel.go). No account; the name changes on every start.
 * - named: `cloudflared tunnel --no-autoupdate run` with the connector token in TUNNEL_TOKEN (the documented
 *   equivalent of `run --token <token>`, kept out of the process list); the hostname is the person's own, routed to
 *   http://127.0.0.1:<port> in their Cloudflare dashboard. cloudflared logs "Registered tunnel connection" per connection.
 * - custom: a command with {port} and a regular expression for the URL in its output; presets for Tailscale Funnel
 *   (`tailscale funnel {port}`, foreground) and ngrok (`ngrok http {port} --log stdout`).
 */
import { z } from 'zod'

export const PROVIDERS = ['quick', 'named', 'custom'] as const
export type Provider = (typeof PROVIDERS)[number]

/** The loopback port the tunnel's origin listens on (DEV_PLAN ports). */
export const TUNNEL_PORT = 8776

const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export interface Preset {
  id: 'tailscale' | 'ngrok'
  label: string
  command: string
  pattern: string
  help: string
}

export const PRESETS: readonly Preset[] = [
  {
    id: 'tailscale',
    label: 'Tailscale Funnel',
    command: 'tailscale funnel {port}',
    pattern: 'https://[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.ts\\.net',
    help: 'Needs Tailscale signed in, with Funnel allowed for this device in the tailnet policy (tailscale.com/kb/1223/funnel).',
  },
  {
    id: 'ngrok',
    label: 'ngrok',
    command: 'ngrok http {port} --log stdout',
    pattern: 'https://[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.ngrok[A-Za-z0-9.-]*',
    help: 'Needs ngrok installed and its authtoken added once (ngrok config add-authtoken).',
  },
]

export const SettingsSchema = z.object({
  provider: z.enum(PROVIDERS).default('quick'),
  named: z.object({ hostname: z.string().trim().toLowerCase().refine((h) => h === '' || HOSTNAME.test(h), 'not a host name').default('') }).default({ hostname: '' }),
  custom: z.object({
    preset: z.enum(['tailscale', 'ngrok', 'other']).default('tailscale'),
    command: z.string().trim().max(500).default('tailscale funnel {port}'),
    pattern: z.string().max(300).default(PRESETS[0]!.pattern),
  }).default({ preset: 'tailscale', command: 'tailscale funnel {port}', pattern: PRESETS[0]!.pattern }),
  /** Whether the tunnel was on when the app last ran: it starts again at app start. */
  on: z.boolean().default(false),
})
export type Settings = z.infer<typeof SettingsSchema>

export const StateSchema = z.object({
  url: z.string().url(),
  provider: z.enum(PROVIDERS),
  pid: z.number().int().positive(),
  startedAt: z.string(),
})
export type State = z.infer<typeof StateSchema>

export const TOKEN = /^[A-Za-z0-9+/=_.-]{20,4000}$/

/** Splits a command line into words, honouring single and double quotes. No shell is ever involved. */
export function splitCommand(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: string | undefined
  let has = false
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = undefined
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      has = true
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur)
      cur = ''
      has = false
    } else {
      cur += ch
    }
  }
  if (quote) throw new Error('the command has an unclosed quote')
  if (has || cur) out.push(cur)
  return out
}

/** The custom command as argv with {port} filled in. */
export function customArgv(command: string, port: number): string[] {
  const words = splitCommand(command).map((w) => w.split('{port}').join(String(port)))
  if (words.length === 0) throw new Error('give the command to run')
  return words
}

/** Hosts that appear in vendors' log lines but are never the tunnel. */
const NEVER = new Set(['api.trycloudflare.com', 'dashboard.ngrok.com', 'ngrok.com', 'www.ngrok.com', 'api.ngrok.com', 'tailscale.com', 'login.tailscale.com', 'www.cloudflare.com', 'developers.cloudflare.com'])

/** Whether a string is a usable public tunnel origin: https, a real host name (not an address or loopback). */
export function publicOrigin(text: string): string | undefined {
  let u: URL
  try {
    u = new URL(text)
  } catch {
    return undefined
  }
  const host = u.hostname.toLowerCase()
  if (u.protocol !== 'https:' || NEVER.has(host) || !HOSTNAME.test(host) || host === 'localhost') return undefined
  return `https://${host}`
}

const QUICK_URL = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/gi

/** The tunnel URL one line of a provider's output carries, if any. */
export function urlFromLine(settings: Settings, line: string): string | undefined {
  if (settings.provider === 'quick') {
    for (const m of line.matchAll(QUICK_URL)) {
      const o = publicOrigin(m[0])
      if (o) return o
    }
    return undefined
  }
  if (settings.provider === 'named') return undefined
  const re = compilePattern(settings.custom.pattern)
  const m = re.exec(line.slice(0, 4000))
  return m ? publicOrigin(m[1] ?? m[0]) : undefined
}

/** A custom URL pattern as a regular expression; throws a readable message when it is not one. */
export function compilePattern(pattern: string): RegExp {
  if (!pattern.trim()) throw new Error('give a pattern that matches the public URL in the command\'s output')
  try {
    return new RegExp(pattern, 'i')
  } catch {
    throw new Error('the URL pattern is not a valid regular expression')
  }
}

/** True for the line cloudflared logs when a connection to Cloudflare's edge is up. */
export function registered(line: string): boolean {
  return line.includes('Registered tunnel connection')
}

export interface Plan {
  command: string
  args: string[]
  env: Record<string, string>
  /** Known before the child prints anything (named tunnels). */
  url?: string
}

/** What to run for these settings, given where cloudflared is (when the provider needs it), the origin's port and the token. */
export function planFor(settings: Settings, o: { cloudflared?: string; port: number; token?: string }): Plan {
  if (settings.provider === 'custom') {
    const [command, ...args] = customArgv(settings.custom.command, o.port)
    compilePattern(settings.custom.pattern)
    return { command: command!, args, env: {} }
  }
  if (!o.cloudflared) throw new Error('cloudflared is not installed')
  if (settings.provider === 'quick') {
    return { command: o.cloudflared, args: ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${o.port}`], env: {} }
  }
  if (!settings.named.hostname) throw new Error('give the host name the tunnel serves (your own domain)')
  if (!o.token) throw new Error('paste the tunnel token from the Cloudflare dashboard first')
  return { command: o.cloudflared, args: ['tunnel', '--no-autoupdate', 'run'], env: { TUNNEL_TOKEN: o.token }, url: `https://${settings.named.hostname}` }
}

/** How to install cloudflared, per OS (developers.cloudflare.com, Cloudflare Tunnel, Downloads). */
export function installHelp(platform: NodeJS.Platform): { os: string; steps: string[] } {
  if (platform === 'darwin') return { os: 'macOS', steps: ['brew install cloudflared', 'or the packages at https://github.com/cloudflare/cloudflared/releases'] }
  if (platform === 'win32') return { os: 'Windows', steps: ['winget install --id Cloudflare.cloudflared', 'or the packages at https://github.com/cloudflare/cloudflared/releases'] }
  return { os: 'Linux', steps: ['the .deb or .rpm package for your machine at https://github.com/cloudflare/cloudflared/releases', 'or the single binary there, put on your PATH'] }
}

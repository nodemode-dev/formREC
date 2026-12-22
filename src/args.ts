export interface Args {
  command: string
  positional: string[]
  flags: Record<string, string | true>
}

/** The family's words for the MCP server, `run mcp` and `--mcp`, said as FormREC's own `mcp`. */
export function ownWords(argv: readonly string[]): readonly string[] {
  if (argv[0] === 'run' && argv[1] === 'mcp') return argv.slice(1)
  return argv[0] === '--mcp' ? ['mcp', ...argv.slice(1)] : argv
}

/** Minimal argv parsing: a command, positionals, --flag and --flag value. */
export function parseArgs(argv: readonly string[]): Args {
  const [command = 'help', ...rest] = argv
  const positional: string[] = []
  const flags: Record<string, string | true> = {}
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? ''
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const [name, inline] = arg.slice(2).split('=', 2) as [string, string | undefined]
    const next = rest[i + 1]
    if (inline !== undefined) flags[name] = inline
    else if (next !== undefined && !next.startsWith('--') && VALUE_FLAGS.has(name)) {
      flags[name] = next
      i += 1
    } else flags[name] = true
  }
  return { command, positional, flags }
}

const VALUE_FLAGS = new Set(['codebase', 'repo-url', 'base-url', 'port', 'guest-port', 'data', 'public-url', 'host', 'recording', 'steps'])

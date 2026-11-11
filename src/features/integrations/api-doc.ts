/**
 * docs/api.md, generated from the code (R4-83: Loom has no open API; FormRec's local API is documented). Every route
 * file lists its routes in its header comment, one per line ("GET /api/x   what it does"); this collects those lines
 * from src/, groups them by listener and file, and writes the reference with how to authenticate.
 *
 *   node dist/src/features/integrations/api-doc.js [root]      prints docs/api.md for the checkout at root
 *
 * tests/integrations-api-doc.test.ts fails when docs/api.md is out of date with the code.
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface RouteLine {
  method: string
  path: string
  note: string
  file: string
}

const LINE = /^\s*\*\s+(GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)\s*(.*)$/

/** The route lines of one file's header comment (the first block comment), with "A | B" lines split in two. */
export function routeLines(source: string, file: string): RouteLine[] {
  const header = /^\s*\/\*\*([\s\S]*?)\*\//.exec(source)?.[1] ?? ''
  const out: RouteLine[] = []
  for (const raw of header.split('\n')) {
    const m = LINE.exec(raw)
    if (!m) continue
    const rest = `${m[2]} ${m[3]}`.trim()
    const pieces = rest.split(/\s+\|\s+(?=(?:GET|POST|PUT|PATCH|DELETE)\s)/)
    let method = m[1]!
    for (const piece of pieces) {
      const p = /^(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(\/\S*)\s*(.*)$/.exec(piece.trim())
      if (!p) continue
      method = p[1] ?? method
      out.push({ method, path: p[2]!.replace(/,$/, ''), note: p[3]!.trim(), file })
    }
  }
  return out
}

async function sources(dir: string, root: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await sources(full, root)))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(path.relative(root, full).split(path.sep).join('/'))
  }
  return out.sort()
}

function listener(file: string): 'loopback' | 'guests' | 'sdk' {
  if (file === 'src/guests/server.ts') return 'guests'
  if (file === 'src/features/integrations/sdk.ts') return 'sdk'
  return 'loopback'
}

const cell = (t: string) => t.replace(/\|/g, '\\|')

export async function apiDoc(root: string): Promise<string> {
  const all: RouteLine[] = []
  // The core first (http.ts, then the studio's), then every other file in path order.
  const first = ['src/server/http.ts', 'src/server/studio-routes.ts']
  const files = (await sources(path.join(root, 'src'), root)).sort((a, b) => (first.indexOf(a) + 1 || 99) - (first.indexOf(b) + 1 || 99) || a.localeCompare(b))
  for (const file of files) all.push(...routeLines(await readFile(path.join(root, file), 'utf8'), file))
  const table = (rows: RouteLine[]) => {
    const lines: string[] = []
    let last = ''
    for (const r of rows) {
      if (r.file !== last) {
        if (last) lines.push('')
        lines.push(`From \`${r.file}\`:`, '', '| method | path | what it does |', '|---|---|---|')
        last = r.file
      }
      lines.push(`| ${r.method} | \`${cell(r.path)}\` | ${cell(r.note)} |`)
    }
    return lines.join('\n')
  }
  const of = (l: ReturnType<typeof listener>) => all.filter((r) => listener(r.file) === l)
  return `# FormRec local API

FormRec's API is the one its own client uses. It is generated from the route lists at the top of the route files
(\`node dist/src/features/integrations/api-doc.js > docs/api.md\` after \`npm run build\`); a test fails when this file
is out of date.

## The loopback server

It listens on 127.0.0.1 only and answers only loopback host names. The port is in \`<data>/servers/\` (see
\`src/store/server-file.ts\`) and in the link \`formrec serve\` prints. Every \`/api\` route needs the run's token:

    Authorization: Bearer <token>

or \`?token=<token>\` for media a \`<video>\` element fetches itself. The token is printed by \`formrec serve\` (it is
in the link it opens) and a new one is made each run. Bodies are JSON unless a row says otherwise; errors are
\`{ "error": "..." }\` with a 4xx or 5xx status.

    curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8770/api/recordings

${table(of('loopback'))}

## The guest listener

HTTPS on the local network, on only while guests are turned on in the studio. A guest pairs with a six-digit code
and then carries a device cookie; it has no access to the token or to the routes above.

${table(of('guests'))}

## The recorder SDK listener

On 127.0.0.1, on only while Settings, Integrations, Recorder SDK is on (port 8774 by default). A web page pairs with a
code the person approves in FormRec and then uses a key bound to its origin. See docs/integrations.md.

${table(of('sdk'))}

## MCP

The same library is available to agents over MCP (\`formrec mcp\`): the \`formrec_*\` tools, listed with their inputs
by any MCP client (\`tools/list\`).
`
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
  process.stdout.write(await apiDoc(root))
}

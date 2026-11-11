/**
 * The 0.8.0 tools as an agent lists them: no tag-shaped text in a description (the skill gate refuses it in the
 * generated references), annotations that say what the tool does with the world, and the one reach rule for remote
 * agents: the relay's own /mcp tools never include a local tool, so only the owner's bridge (full local set, as before
 * 0.8.0) reaches them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Library } from '../src/store/library.js'
import { buildServer } from '../src/mcp/server.js'
import { registerRelayTools } from '../src/relay/mcp-tools.js'
import { tempDir } from './helpers.js'

export const NEW_TOOLS = [
  'formrec_objects_list', 'formrec_objects_content', 'formrec_object_share', 'formrec_object_interact', 'formrec_folder_create', 'formrec_folder_update',
  'formrec_folder_delete', 'formrec_agent_prompt_to_jira', 'formrec_interactive_demo', 'formrec_interactive_export', 'formrec_live_destinations',
  'formrec_live_status', 'formrec_auto_zoom', 'formrec_keycast', 'formrec_redact_scan', 'formrec_redact_apply', 'formrec_make_clips', 'formrec_list_clips',
  'formrec_scene_chapters',
]
const TAG = /<\/?[A-Za-z][A-Za-z0-9_.:-]*>/

let local: Client
let relay: Client

async function connect(server: McpServer): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(b)
  return client
}

beforeAll(async () => {
  const dataDir = await tempDir('formrec-new-tools-')
  const library = new Library(dataDir)
  local = await connect(buildServer({ library, playerBase: async () => undefined }, '0.0.0-test'))
  const relayServer = new McpServer({ name: 'formrec-relay', version: '0.0.0-test' })
  registerRelayTools(relayServer, {} as never, { email: 'a@example.com', scope: ['formrec.read', 'formrec.write'] })
  relay = await connect(relayServer)
}, 60_000)
afterAll(async () => { await local?.close(); await relay?.close() })

describe('the 0.8.0 tools', () => {
  it('are all registered, with no tag-shaped text in the description or in any argument description', async () => {
    const tools = new Map((await local.listTools()).tools.map((t) => [t.name, t]))
    for (const name of NEW_TOOLS) {
      const t = tools.get(name)
      expect(t, name).toBeDefined()
      expect(TAG.test(t!.description ?? ''), `${name} description`).toBe(false)
      expect(TAG.test(JSON.stringify(t!.inputSchema)), `${name} arguments`).toBe(false)
    }
  })

  it('say which tools can send data to an outside service (open world) and which cannot', async () => {
    const tools = new Map((await local.listTools()).tools.map((t) => [t.name, t]))
    for (const name of ['formrec_agent_prompt_to_jira', 'formrec_make_clips', 'formrec_list_clips']) expect(tools.get(name)!.annotations, name).toMatchObject({ openWorldHint: true })
    for (const name of ['formrec_objects_list', 'formrec_objects_content', 'formrec_live_status', 'formrec_folder_delete', 'formrec_redact_apply']) expect(tools.get(name)!.annotations, name).toMatchObject({ openWorldHint: false })
    expect(tools.get('formrec_folder_delete')!.annotations).toMatchObject({ destructiveHint: true })
    expect(tools.get('formrec_redact_apply')!.annotations).toMatchObject({ destructiveHint: true })
    expect(tools.get('formrec_live_destinations')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true })
  })

  it('are none of them offered by the relay\'s /mcp tools, whatever the scope', async () => {
    const names = (await relay.listTools()).tools.map((t) => t.name)
    expect(names.length).toBeGreaterThan(0)
    for (const name of NEW_TOOLS) expect(names, name).not.toContain(name)
    expect(names.every((n) => n.startsWith('formrec_relay_'))).toBe(true)
  })
})

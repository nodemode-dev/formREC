/**
 * Who writes the outputs. One interface, three providers:
 * - anthropic: the Messages API with the key the person entered in Settings (https://api.anthropic.com/v1/messages,
 *   headers x-api-key, anthropic-version, content-type). The only provider that leaves this computer.
 * - agent: the person's own agent (Claude Code, Codex, Cursor) over MCP. It cannot be called from here: generating with
 *   it returns the recording's material and the instruction (formrec_ai_material), and the agent saves what it wrote
 *   with formrec_ai_set.
 * - local: the heuristics in heuristic.ts, with no model and no network; always works.
 */
import { z } from 'zod'
import type { Kind, ProviderId, Target, Tone } from './schema.js'

export interface Message { role: 'user' | 'assistant'; content: string }
export interface CompleteOptions { system?: string; maxTokens?: number; model?: string }

export interface Provider {
  id: ProviderId
  model?: string
  complete(messages: Message[], opts?: CompleteOptions): Promise<string>
  translate(texts: string[], to: string): Promise<string[]>
}

export class ProviderError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message)
  }
}

/** The agent provider was asked to write: the caller hands the material to the agent instead. */
export class AgentPending extends ProviderError {
  constructor() {
    super('Your agent writes this: ask it to call formrec_ai_material, then formrec_ai_set with what it wrote.', 409)
  }
}

export const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
export const ANTHROPIC_VERSION = '2023-06-01'

const Reply = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
const ErrorReply = z.object({ error: z.object({ message: z.string() }) })

export type Fetch = typeof fetch

export function anthropicProvider(key: string, model: string, fetcher: Fetch = fetch): Provider {
  const complete = async (messages: Message[], opts: CompleteOptions = {}): Promise<string> => {
    let res: Response
    try {
      res = await fetcher(ANTHROPIC_URL, {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json' },
        body: JSON.stringify({ model: opts.model ?? model, max_tokens: opts.maxTokens ?? 2048, ...(opts.system ? { system: opts.system } : {}), messages }),
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      throw new ProviderError(`The Anthropic API could not be reached: ${(error as Error).message}`)
    }
    const body: unknown = await res.json().catch(() => ({}))
    if (!res.ok) {
      const said = ErrorReply.safeParse(body)
      throw new ProviderError(`The Anthropic API answered ${res.status}${said.success ? `: ${said.data.error.message}` : ''}`, res.status === 401 ? 401 : 502)
    }
    const parsed = Reply.safeParse(body)
    if (!parsed.success) throw new ProviderError('The Anthropic API answered in a shape FormRec does not know.')
    return parsed.data.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('').trim()
  }
  return {
    id: 'anthropic',
    model,
    complete,
    async translate(texts, to) {
      const numbered = texts.map((t, i) => `<text n="${i + 1}">\n${t}\n</text>`).join('\n')
      const out = await complete([{ role: 'user', content: `Translate each text into the language with the BCP 47 tag "${to}". Keep Markdown, timestamps and URLs as they are. Answer with the same <text n="..."> wrappers and nothing else.\n\n${numbered}` }], { maxTokens: 4096 })
      return texts.map((t, i) => new RegExp(`<text n="${i + 1}">\\n?([\\s\\S]*?)\\n?</text>`).exec(out)?.[1]?.trim() ?? t)
    },
  }
}

export function agentProvider(): Provider {
  return {
    id: 'agent',
    complete: () => Promise.reject(new AgentPending()),
    translate: () => Promise.reject(new AgentPending()),
  }
}

/** The local provider has no model: generators call the heuristics directly. complete() answers only from retrieval. */
/**
 * The transcripts feature's contract (src/features/transcripts/translate.ts): one translated line per input line, in
 * order, through the provider chosen in Settings, AI. Only the Anthropic provider can translate; with any other (or
 * no key) it throws an error whose code is 'not-configured', which the transcripts feature turns into a clear message.
 */
export async function translate(text: string[], to: string, opts: { dataDir?: string; from?: string } = {}): Promise<string[]> {
  const notConfigured = (message: string): Error => Object.assign(new Error(message), { code: 'not-configured' })
  if (!opts.dataDir) throw notConfigured('Translation needs the data folder to find the AI settings.')
  // Loaded here, not at the top: engine.ts imports this module.
  const { AiEngine } = await import('./engine.js')
  const { Library } = await import('../../store/library.js')
  const engine = new AiEngine({ library: new Library(opts.dataDir), dataDir: opts.dataDir })
  const settings = await engine.settings()
  if (settings.provider !== 'anthropic' || !settings.hasKey) {
    throw notConfigured('Caption translation needs the Anthropic provider with a key (Settings, AI).')
  }
  const provider = await engine.provider('anthropic')
  const out = await provider.translate(text, to)
  if (out.length !== text.length) throw new ProviderError(`the provider answered ${out.length} lines for ${text.length}`, 502)
  return out
}

export function localProvider(): Provider {
  return {
    id: 'local',
    complete: () => Promise.reject(new ProviderError('The local provider has no language model; it makes outputs from templates.', 400)),
    translate: () => Promise.reject(new ProviderError('Translation needs the Anthropic provider or your agent (Settings, AI).', 400)),
  }
}

const SHAPE: Partial<Record<Kind, string>> = {
  title: 'Answer with one title, at most 70 characters, no quotes.',
  summary: 'Answer with a summary of two to four sentences.',
  chapters: 'Answer with one chapter per line as "M:SS Title" (times from the transcript), nothing else.',
  tasks: 'Answer with one action item per line as "M:SS Task" (the time it was said), nothing else. Only things someone must do.',
  cuts: 'Answer with one suggested cut per line as "M:SS-M:SS reason" (silences, filler words, rambles, repeats), nothing else.',
  overlays: 'Answer with one overlay per line as "M:SS [intro|point|outro] text": an intro title card, key-point highlights, an outro card.',
}

const WHAT: Record<Kind, string> = {
  title: 'Write a title for this recording.',
  summary: 'Write a summary of this recording to show below the video.',
  chapters: 'Split this recording into chapters by topic.',
  tasks: 'List the action items in this recording.',
  ctas: 'List the links worth offering as calls to action, one per line as "M:SS label URL".',
  notes: 'Write meeting notes and a recap: attendees, recap, highlights with timestamps, action items with owners where said, in Markdown.',
  'jira-updates': 'Suggest Jira work-item updates from this recording (create, update, transition), one per line with the timestamp it comes from.',
  'speaker-notes': 'Write short speaker notes for re-recording this: one bullet per point, in order.',
  cuts: 'Suggest cuts that would tighten this recording.',
  overlays: 'Suggest overlays for this recording.',
  'agent-prompt': 'Turn this recording into a step-by-step prompt for a coding agent: goal, a numbered action plan with the timestamp, page, code and frame of each step, requests heard, and how to know it is done. Markdown.',
  'doc-sop': 'Write a standard operating procedure (purpose, scope, numbered procedure with the frame image of each step as ![Step n](file), notes) in Markdown.',
  'doc-guide': 'Write a step-by-step guide in Markdown, with the frame image of each step as ![Step n](file) under it.',
  'doc-pr': 'Write a pull request description (summary, changes, how to test) in Markdown.',
  'doc-qa': 'Write QA steps (numbered steps, each with the expected result) in Markdown.',
  'doc-code': 'Write code documentation for the code this recording shows, in Markdown.',
  'doc-confluence': 'Write a Confluence-style page (title, key points, step by step with the frame images, a link to the video) in Markdown.',
  'issue-jira': 'Write a Jira bug report: summary line, description, steps to reproduce, expected, actual, video link with timestamp. Jira-friendly Markdown.',
  'issue-linear': 'Write a Linear issue: title line, description, steps to reproduce, expected, actual, video link with timestamp. Markdown.',
  'issue-github': 'Write a GitHub issue: a "## " title line, description, steps to reproduce, expected, actual, video link with timestamp. GitHub Markdown.',
  'msg-slack': 'Write a Slack message to post with the recording link (Slack mrkdwn: *bold*, bullets).',
  'msg-teams': 'Write a Microsoft Teams message to post with the recording link (Markdown).',
  'msg-email': 'Write an email to send with the recording link, starting with a "Subject: " line.',
  'msg-jira': 'Write a Jira comment to add with the recording link.',
}

/** The instruction for one output: what the anthropic provider sends and what the agent provider hands the agent. */
export function instruction(kind: Kind, opts: { tone?: Tone; target?: Target } = {}): string {
  const parts = [WHAT[kind]]
  if (SHAPE[kind]) parts.push(SHAPE[kind]!)
  if (kind.startsWith('msg-')) parts.push(`Tone: ${opts.tone ?? 'neutral'}. Include the player link if one is given.`)
  if (kind === 'agent-prompt') parts.push(`The agent is ${opts.target === 'cursor' ? 'Cursor' : opts.target === 'codex' ? 'Codex' : 'Claude Code'}.`)
  parts.push('Use only what the material says; do not invent names, numbers or links. No emoji, no em dashes.')
  return parts.join(' ')
}

export const SYSTEM = 'You write short, accurate material from screen recordings for FormRec, a local recording app. You are given the recording material and one instruction.'

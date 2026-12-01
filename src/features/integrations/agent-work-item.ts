/**
 * Send a recording's prompt for an agent to Jira as a work item, assigned to an agent account or a person (Loom's
 * "Record for agent" can be opened as a Jira work item assigned to an agent). It uses the Jira connection saved in
 * Settings, Integrations (site, email, API token, project, issue type) and two documented Jira Cloud REST v3 calls:
 *
 * - Find users, GET /rest/api/3/user/search?query=<text>&maxResults=<n>: the active users matching a name or email,
 *   each with accountId, accountType (atlassian | app | customer | unknown), displayName and active. Only used when
 *   the person gave a name or email instead of an account id.
 * - Create issue, POST /rest/api/3/issue with {"fields": {"project": {"key"}, "issuetype": {"name"}, "summary",
 *   "description" (Atlassian Document Format), "labels": [...], "assignee": {"accountId"}}}; the reply is 201 with
 *   {id, key, self}.
 *
 * Pages: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-post and
 * https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-user-search/#api-rest-api-3-user-search-get
 * (the request and reply shapes above are from Atlassian's published OpenAPI document for those operations).
 * The token is never repeated in an error (outgoing.ts).
 */
import { z } from 'zod'
import type { Connections } from './connections.js'
import { service } from './connections.js'
import { adf } from './issues.js'
import { OutgoingError, sendOk } from './outgoing.js'
import type { Subject } from './subject.js'

/** Jira's description limit is 32,767 characters; leave room for the heading lines. */
export const PROMPT_MAX = 30_000
export const LABELS = ['formrec', 'agent-prompt'] as const

export const AssigneeSchema = z.object({
  /** agent: an app or agent account; person: a regular Atlassian account. Only guides a name or email lookup. */
  kind: z.enum(['agent', 'person']).default('agent'),
  /** Jira's own account id, used as given (no lookup). */
  accountId: z.string().min(1).max(128).regex(/^[A-Za-z0-9:_-]+$/).optional(),
  /** A name or email to look up with Find users. */
  query: z.string().trim().min(1).max(200).optional(),
})
export type Assignee = z.infer<typeof AssigneeSchema>

export interface JiraUser { accountId: string; accountType?: string; displayName?: string; emailAddress?: string; active?: boolean }

export interface AgentWorkItem {
  service: 'jira'
  id: string
  url: string
  assignee?: { accountId: string; displayName?: string; kind: Assignee['kind'] }
  /** The prompt was longer than Jira allows and was cut; the full prompt is in the recording's AI panel. */
  truncated: boolean
}

function basic(email: string, token: string): string {
  return `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`
}

/** The account a name or email means: an exact match of the email or display name, else the only candidate of the kind. */
export function pickUser(users: readonly JiraUser[], query: string, kind: Assignee['kind']): JiraUser {
  const wanted = kind === 'agent' ? 'app' : 'atlassian'
  const ofKind = users.filter((u) => u.active !== false && u.accountType === wanted)
  const q = query.trim().toLowerCase()
  const exact = ofKind.filter((u) => u.emailAddress?.toLowerCase() === q || u.displayName?.toLowerCase() === q)
  const found = exact.length === 1 ? exact : ofKind.length === 1 ? ofKind : []
  if (found[0]) return found[0]
  const seen = users.slice(0, 5).map((u) => `${u.displayName ?? 'unnamed'} (${u.accountType ?? 'unknown'})`).join(', ')
  const what = kind === 'agent' ? 'agent (app) account' : 'person'
  throw new OutgoingError(
    ofKind.length === 0
      ? `Jira found no ${what} for "${query}"${seen ? `; it found ${seen}` : ''}. Give the account id instead.`
      : `More than one ${what} matches "${query}": ${ofKind.slice(0, 5).map((u) => u.displayName ?? 'unnamed').join(', ')}. Use the exact name or email, or give the account id.`,
  )
}

export async function findJiraUsers(c: Connections, query: string): Promise<JiraUser[]> {
  const jira = service(c, 'jira')
  if (!jira) throw new OutgoingError('Jira is not connected: add the site, email, API token and project in Settings, Integrations')
  const url = `${jira.site.replace(/\/+$/, '')}/rest/api/3/user/search?query=${encodeURIComponent(query)}&maxResults=20`
  const reply = await sendOk('Jira', { url, headers: { Authorization: basic(jira.email, jira.token), Accept: 'application/json' } })
  return (Array.isArray(reply.json) ? reply.json : []).flatMap((u): JiraUser[] => {
    const o = u as Record<string, unknown>
    return typeof o['accountId'] === 'string'
      ? [{ accountId: o['accountId'], accountType: typeof o['accountType'] === 'string' ? o['accountType'] : undefined, displayName: typeof o['displayName'] === 'string' ? o['displayName'] : undefined, emailAddress: typeof o['emailAddress'] === 'string' ? o['emailAddress'] : undefined, active: typeof o['active'] === 'boolean' ? o['active'] : undefined }]
      : []
  })
}

export interface AgentWorkItemInput {
  /** The prompt text (ai feature's agent prompt). */
  prompt: string
  assignee?: Assignee
  /** The work item's summary; default "Agent task: <recording title>". */
  title?: string
  /** Overrides the issue type saved with the connection. */
  issueType?: string
}

export async function createAgentWorkItem(c: Connections, s: Subject, input: AgentWorkItemInput): Promise<AgentWorkItem> {
  const jira = service(c, 'jira')
  if (!jira) throw new OutgoingError('Jira is not connected: add the site, email, API token and project in Settings, Integrations')
  const site = jira.site.replace(/\/+$/, '')
  let user: JiraUser | undefined
  const who = input.assignee
  if (who?.accountId) user = { accountId: who.accountId }
  else if (who?.query) user = pickUser(await findJiraUsers(c, who.query), who.query, who.kind)
  const truncated = input.prompt.length > PROMPT_MAX
  // The cut never splits a character made of two UTF-16 units: a lone half is not valid text and Jira refuses it.
  const head = input.prompt.slice(0, PROMPT_MAX)
  const prompt = truncated ? `${/[\ud800-\udbff]$/.test(head) ? head.slice(0, -1) : head}\n\n[The prompt was cut here; the full prompt is in FormREC.]` : input.prompt
  // Jira refuses a summary with a line break.
  const summary = (input.title ?? `Agent task: ${s.title}`).replace(/\s+/g, ' ').trim().slice(0, 250)
  const reply = await sendOk('Jira', {
    url: `${site}/rest/api/3/issue`,
    headers: { Authorization: basic(jira.email, jira.token), Accept: 'application/json' },
    json: {
      fields: {
        project: { key: jira.project },
        issuetype: { name: input.issueType ?? jira.issueType },
        summary,
        description: adf(`Recording: ${s.link}\n\n${prompt}`, s.link),
        labels: [...LABELS],
        ...(user ? { assignee: { accountId: user.accountId } } : {}),
      },
    },
  })
  const key = String((reply.json as { key?: unknown })?.key ?? '')
  if (!key) throw new OutgoingError('Jira did not return the new work item')
  return {
    service: 'jira',
    id: key,
    url: `${site}/browse/${encodeURIComponent(key)}`,
    ...(user ? { assignee: { accountId: user.accountId, ...(user.displayName ? { displayName: user.displayName } : {}), kind: who?.kind ?? 'agent' } } : {}),
    truncated,
  }
}

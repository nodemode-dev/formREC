/**
 * Create an issue or work item from a recording through each service's REST API, with the token the person entered:
 * Jira Cloud (REST v3, the description in Atlassian Document Format), Linear (GraphQL issueCreate) and GitHub (REST
 * issues). The text is the ai feature's bug report when it exists, else the summary, then the link and chapters.
 * Without a token, links.ts newIssueLinks gives the prefilled "new issue" page instead.
 */
import type { Connections } from './connections.js'
import { service } from './connections.js'
import { issueBody } from './links.js'
import { OutgoingError, sendOk } from './outgoing.js'
import type { Subject } from './subject.js'

export type IssueService = 'jira' | 'linear' | 'github'
export interface Created {
  service: IssueService
  id: string
  url: string
}

/**
 * Atlassian Document Format: one paragraph per line, the recording link as a link mark. Lines between a pair of
 * ``` fences (a code snippet in a bug report) become one codeBlock.
 */
export function adf(text: string, link?: string): Record<string, unknown> {
  const content: Record<string, unknown>[] = []
  let fenced: string[] | undefined
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('```')) {
      if (fenced) {
        content.push({ type: 'codeBlock', content: [{ type: 'text', text: fenced.join('\n') || ' ' }] })
        fenced = undefined
      } else fenced = []
      continue
    }
    if (fenced) {
      fenced.push(line)
      continue
    }
    content.push(adfLine(line, link))
  }
  if (fenced) content.push({ type: 'codeBlock', content: [{ type: 'text', text: fenced.join('\n') || ' ' }] })
  return { type: 'doc', version: 1, content }
}

function adfLine(line: string, link?: string): Record<string, unknown> {
  if (link && line.includes(link)) {
    const [before, after] = [line.slice(0, line.indexOf(link)), line.slice(line.indexOf(link) + link.length)]
    return { type: 'paragraph', content: [
      ...(before ? [{ type: 'text', text: before }] : []),
      { type: 'text', text: link, marks: [{ type: 'link', attrs: { href: link } }] },
      ...(after ? [{ type: 'text', text: after }] : []),
    ] }
  }
  return line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph', content: [] }
}

function basic(email: string, token: string): string {
  return `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`
}

export async function createIssue(c: Connections, which: IssueService, s: Subject, title?: string): Promise<Created> {
  const summary = (title ?? s.title).slice(0, 250)
  const body = issueBody(s, which)
  if (which === 'jira') {
    const jira = service(c, 'jira')
    if (!jira) throw new OutgoingError('Jira is not connected: add the site, email, API token and project in Settings, Integrations')
    const site = jira.site.replace(/\/+$/, '')
    const reply = await sendOk('Jira', {
      url: `${site}/rest/api/3/issue`,
      headers: { Authorization: basic(jira.email, jira.token), Accept: 'application/json' },
      json: { fields: { project: { key: jira.project }, issuetype: { name: jira.issueType }, summary, description: adf(body, s.link) } },
    })
    const key = String((reply.json as { key?: unknown })?.key ?? '')
    if (!key) throw new OutgoingError('Jira did not return the new work item')
    return { service: 'jira', id: key, url: `${site}/browse/${encodeURIComponent(key)}` }
  }
  if (which === 'linear') {
    const linear = service(c, 'linear')
    if (!linear) throw new OutgoingError('Linear is not connected: add an API key and team in Settings, Integrations')
    const reply = await sendOk('Linear', {
      url: `${(linear.apiBase ?? 'https://api.linear.app').replace(/\/+$/, '')}/graphql`,
      headers: { Authorization: linear.token },
      json: {
        query: 'mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }',
        variables: { input: { teamId: linear.teamId, title: summary, description: body } },
      },
    })
    const data = reply.json as { data?: { issueCreate?: { success?: boolean; issue?: { identifier?: string; url?: string } } }; errors?: { message?: string }[] }
    const issue = data?.data?.issueCreate?.issue
    if (!data?.data?.issueCreate?.success || !issue?.url) throw new OutgoingError(`Linear refused the issue${data?.errors?.[0]?.message ? `: ${data.errors[0].message}` : ''}`)
    return { service: 'linear', id: issue.identifier ?? '', url: issue.url }
  }
  const gh = service(c, 'github')
  if (!gh) throw new OutgoingError('GitHub is not connected: add the repository in Settings, Integrations')
  if (!gh.token) throw new OutgoingError('GitHub has no token: use the prefilled new issue link, or add a token in Settings, Integrations')
  const reply = await sendOk('GitHub', {
    url: `${(gh.apiBase ?? 'https://api.github.com').replace(/\/+$/, '')}/repos/${gh.repo}/issues`,
    headers: { Authorization: `Bearer ${gh.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    json: { title: summary, body, ...(gh.labels?.length ? { labels: gh.labels } : {}) },
  })
  const j = reply.json as { number?: number; html_url?: string }
  if (!j?.html_url) throw new OutgoingError('GitHub did not return the new issue')
  return { service: 'github', id: String(j.number ?? ''), url: j.html_url }
}

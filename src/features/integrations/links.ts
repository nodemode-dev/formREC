/**
 * The no-token paths: links that open another app with the recording already filled in. Email (mailto and Gmail's
 * compose page), social share intents (LinkedIn, X, Facebook), prefilled "new issue" pages (GitHub, GitLab, Jira,
 * Linear), and "copy as rich link" (HTML with the poster, and Markdown) for apps FormRec has no full integration
 * with: Salesforce, HubSpot, Zendesk, Intercom, Google Docs, Notion, Trello, Medium. Sending mail from FormRec itself
 * (SMTP) is out of scope: the person's mail app sends it.
 */
import type { Connections } from './connections.js'
import { service } from './connections.js'
import type { IssueTarget, Subject } from './subject.js'
import { clock, issueText } from './subject.js'

const q = encodeURIComponent

/** Keep prefilled links under what browsers and servers accept. */
const URL_LIMIT = 7500

function cap(text: string, room: number): string {
  return text.length > room ? `${text.slice(0, Math.max(0, room - 3))}...` : text
}

export function plainBody(s: Subject, extra?: string): string {
  const lines = [s.title, s.link, '']
  if (s.summary) lines.push(s.summary, '')
  if (s.chapters.length > 0) lines.push('Chapters:', ...s.chapters.slice(0, 20).map((c) => `${clock(c.startMs)}  ${c.title}`), '')
  if (s.gif ?? s.poster) lines.push(`Preview: ${s.gif ?? s.poster}`, '')
  if (extra) lines.push(extra, '')
  if (s.local) lines.push('(This link opens FormRec on the computer that made the recording.)')
  return lines.join('\n').trim()
}

/** The body of a new issue; `target` picks the ai feature's issue text written for that service (issue-<target>). */
export function issueBody(s: Subject, target?: IssueTarget): string {
  const parts = [`Recording: ${s.link}`, '']
  const ai = issueText(s, target)
  if (ai) parts.push(ai, '')
  else if (s.summary) parts.push(s.summary, '')
  if (s.chapters.length > 0) parts.push('Chapters:', ...s.chapters.slice(0, 30).map((c) => `- ${clock(c.startMs)} ${c.title}`))
  return parts.join('\n').trim()
}

export function mailto(s: Subject, to = ''): string {
  return `mailto:${q(to)}?subject=${q(s.title)}&body=${q(cap(plainBody(s), 1800))}`
}

export function gmail(s: Subject): string {
  return `https://mail.google.com/mail/?view=cm&fs=1&su=${q(s.title)}&body=${q(cap(plainBody(s), 1800))}`
}

export function social(s: Subject): { linkedin: string; x: string; facebook: string } {
  return {
    linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${q(s.link)}`,
    x: `https://twitter.com/intent/tweet?url=${q(s.link)}&text=${q(cap(s.title, 200))}`,
    facebook: `https://www.facebook.com/sharer/sharer.php?u=${q(s.link)}`,
  }
}

export interface OutgoingLink { id: 'linkedin' | 'x' | 'facebook' | 'gmail' | 'email'; label: string; href: string }

/**
 * Every link that opens another app to share one recording (LinkedIn, X, Facebook, Gmail, the mail app), in the order
 * the buttons are drawn. This is the one place they are built: the Integrations targets route and MCP tool answer with
 * it, and the Share dialog asks the same route (with the link it is showing) for the hrefs of its buttons.
 */
export function outgoingLinks(s: Subject): OutgoingLink[] {
  const so = social(s)
  return [
    { id: 'linkedin', label: 'LinkedIn', href: so.linkedin },
    { id: 'x', label: 'X', href: so.x },
    { id: 'facebook', label: 'Facebook', href: so.facebook },
    { id: 'gmail', label: 'Gmail', href: gmail(s) },
    { id: 'email', label: 'Email', href: mailto(s) },
  ]
}

/** HTML for pasting into a rich editor: the poster (or GIF) linked to the recording, then the title as a link. */
export function richLinkHtml(s: Subject): string {
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const img = s.gif ?? s.poster
  const picture = img ? `<a href="${esc(s.link)}"><img src="${esc(img)}" alt="${esc(s.title)}" width="480" height="270"></a><br>` : ''
  return `${picture}<a href="${esc(s.link)}">${esc(s.title)}</a> (${clock(s.durationMs)})`
}

export function richLinkMarkdown(s: Subject): string {
  const md = (t: string) => t.replace(/([\\[\]()*_`])/g, '\\$1')
  const img = s.gif ?? s.poster
  return `${img ? `[![${md(s.title)}](${img})](${s.link})\n` : ''}[${md(s.title)}](${s.link}) (${clock(s.durationMs)})`
}

export interface NewIssueLinks {
  github?: string
  gitlab?: string
  jira?: string
  linear?: string
}

/** Prefilled "new issue" pages for the services whose project the person named (no token needed). */
export function newIssueLinks(s: Subject, c: Connections): NewIssueLinks {
  const out: NewIssueLinks = {}
  const gh = service(c, 'github')
  if (gh) out.github = `https://github.com/${gh.repo}/issues/new?title=${q(s.title)}&body=${q(cap(issueBody(s, 'github'), URL_LIMIT - 200))}`
  const gl = service(c, 'gitlab')
  if (gl) out.gitlab = `${gl.site.replace(/\/+$/, '')}/${gl.project}/-/issues/new?${q('issue[title]')}=${q(s.title)}&${q('issue[description]')}=${q(cap(issueBody(s, 'github'), URL_LIMIT - 300))}`
  const jira = service(c, 'jira')
  if (jira) out.jira = `${jira.site.replace(/\/+$/, '')}/secure/CreateIssueDetails!init.jspa?pname=${q(jira.project)}&issuetypeName=${q(jira.issueType)}&summary=${q(s.title)}&description=${q(cap(issueBody(s, 'jira'), URL_LIMIT - 300))}`
  const linear = service(c, 'linear')
  out.linear = `https://linear.app/${linear?.teamKey ? `team/${q(linear.teamKey)}/` : ''}new?title=${q(s.title)}&description=${q(cap(issueBody(s, 'linear'), URL_LIMIT - 200))}`
  return out
}

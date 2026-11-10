/**
 * The messages FormRec posts to Slack and Microsoft Teams incoming webhooks: the title as a link, the poster, the
 * summary (the ai feature's when it exists) and the chapters. Slack gets Block Kit, Teams an Adaptive Card in the
 * "message" envelope its incoming webhooks and Workflows accept. With previews off (R3-24), the poster and summary are
 * left out and only the title and link are sent. Every string is plain text: Slack mrkdwn control characters in a
 * title are escaped so a title cannot become a mention or a link.
 */
import type { Subject } from './subject.js'
import { clock } from './subject.js'

export interface MessageOptions {
  previews: boolean
  /** Text the person or the agent adds above the card. */
  note?: string
}

/** Slack: &, < and > are the only characters its mrkdwn treats as markup. */
export function slackEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function chapterLines(s: Subject, max = 8): string[] {
  return s.chapters.slice(0, max).map((c) => `${clock(c.startMs)}  ${c.title}`)
}

export function slackMessage(s: Subject, opts: MessageOptions): Record<string, unknown> {
  const blocks: Record<string, unknown>[] = []
  if (opts.note) blocks.push({ type: 'section', text: { type: 'plain_text', text: opts.note.slice(0, 2900) } })
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*<${s.link}|${slackEscape(s.title)}>*  ${clock(s.durationMs)}` } })
  if (opts.previews && s.poster) blocks.push({ type: 'image', image_url: s.poster, alt_text: s.title.slice(0, 1900), title: { type: 'plain_text', text: s.title.slice(0, 1900) } })
  if (opts.previews && s.summary) blocks.push({ type: 'section', text: { type: 'plain_text', text: s.summary.slice(0, 2900) } })
  const chapters = chapterLines(s)
  if (opts.previews && chapters.length > 0) blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: chapters.join('\n').slice(0, 2900) }] })
  blocks.push({ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Watch' }, url: s.link, action_id: 'formrec-watch' }] })
  return { text: `${opts.note ? `${opts.note}\n` : ''}${s.title}: ${s.link}`, unfurl_links: false, blocks }
}

export function teamsMessage(s: Subject, opts: MessageOptions): Record<string, unknown> {
  const body: Record<string, unknown>[] = []
  if (opts.note) body.push({ type: 'TextBlock', text: opts.note, wrap: true })
  body.push({ type: 'TextBlock', text: s.title, weight: 'Bolder', size: 'Medium', wrap: true })
  body.push({ type: 'TextBlock', text: clock(s.durationMs), isSubtle: true, spacing: 'None' })
  if (opts.previews && s.poster) body.push({ type: 'Image', url: s.poster, altText: s.title, size: 'Stretch', selectAction: { type: 'Action.OpenUrl', url: s.link } })
  if (opts.previews && s.summary) body.push({ type: 'TextBlock', text: s.summary, wrap: true })
  const chapters = chapterLines(s)
  if (opts.previews && chapters.length > 0) body.push({ type: 'TextBlock', text: chapters.join('\n\n'), wrap: true, isSubtle: true })
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      contentUrl: null,
      content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body, actions: [{ type: 'Action.OpenUrl', title: 'Watch', url: s.link }] },
    }],
  }
}

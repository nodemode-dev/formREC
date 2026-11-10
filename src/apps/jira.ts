/**
 * The Jira app's server half (apps/jira/ is the Atlassian Forge app). The Forge panel finds FormRec links in the
 * issue and iframes each share's /e/ page itself; this one route only gives its Forge function the title, duration,
 * chapters and privacy of a link, over Forge's backend fetch. Route, under /apps/jira/:
 * - POST lookup: body {"link": "<share link>"}, header "Authorization: Bearer <shared secret>" (the same secret is a
 *   Forge encrypted variable). Answers {preview, title, durationMs, embedUrl, url, chapters} or 404 for a link that
 *   is not a share here. A share that hides previews answers only the url and embedUrl.
 */
import { z } from 'zod'
import { header, readRaw, safeEqual, sendJson, type DevShareInfo } from './dev-common.js'
import type { IntegrationApp } from './types.js'

const Body = z.object({ link: z.string().url().max(2000) })

export const jiraApp: IntegrationApp = {
  id: 'jira',
  title: 'Jira',
  description: 'A Forge panel on Jira issues plays the FormRec links in the description and comments inline.',
  folder: 'apps/jira',
  fields: [{ key: 'secret', label: 'Shared secret', secret: true, required: true, help: 'Also set as the Forge variable FORMREC_SECRET (forge variables set --encrypt).' }],
  async handle(req, res, parts, _url, ctx) {
    if (parts[0] !== 'lookup' || parts.length !== 1) return false
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'POST only' })
      return true
    }
    const secret = (await ctx.config('jira')).secret ?? ''
    const given = /^Bearer (.+)$/.exec(header(req, 'authorization'))?.[1] ?? ''
    if (secret === '' || !safeEqual(secret, given)) {
      sendJson(res, 401, { error: 'bad secret' })
      return true
    }
    const raw = await readRaw(req, 16 * 1024)
    let link: string | undefined
    try {
      link = raw ? Body.parse(JSON.parse(raw.toString('utf8'))).link : undefined
    } catch {
      link = undefined
    }
    if (!link) {
      sendJson(res, 400, { error: 'send {"link": ...}' })
      return true
    }
    const info = (await ctx.lookup(link).catch(() => undefined)) as DevShareInfo | undefined
    if (!info) {
      sendJson(res, 404, { error: 'not a share here' })
      return true
    }
    sendJson(
      res,
      200,
      info.preview
        ? { preview: true, url: info.url, embedUrl: info.embedUrl, title: info.title, durationMs: info.durationMs, chapters: info.chapters ?? [] }
        : { preview: false, url: info.url, embedUrl: info.embedUrl },
    )
    return true
  },
}

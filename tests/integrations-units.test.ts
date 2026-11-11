/** The integrations feature's pure parts: the calendar parser, webhook signatures and retries, CTA presets, messages, links. */
import { describe, expect, it } from 'vitest'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { meetingsFrom, occurrences, parseTime, readCalendar, unfold, joinUrlOf } from '../src/features/integrations/calendar.js'
import { deliver, sign, verify } from '../src/features/integrations/webhooks.js'
import { checkCtaLink, ctaFromPreset, CTA_PRESETS } from '../src/features/integrations/cta-presets.js'
import { slackEscape, slackMessage } from '../src/features/integrations/messages.js'
import { mailto, richLinkMarkdown } from '../src/features/integrations/links.js'
import { hint, outgoingUrl } from '../src/features/integrations/connections.js'
import { send } from '../src/features/integrations/outgoing.js'
import type { Subject } from '../src/features/integrations/subject.js'
import { plan } from '../web/src/features/integrations-send.js'
import { due, soon } from '../web/src/features/integrations-meetings.js'
import { fakeServices } from './integrations-fake.js'
import { tempDir } from './helpers.js'

const ICS = [
  'BEGIN:VCALENDAR',
  'BEGIN:VTIMEZONE', 'TZID:Europe/Paris', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'END:STANDARD', 'END:VTIMEZONE',
  'BEGIN:VEVENT', 'UID:weekly@x', 'DTSTART:20261109T150000Z', 'DTEND:20261109T153000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4',
  'EXDATE:20261111T150000Z', 'SUMMARY:Design review\\, weekly', 'DESCRIPTION:Join: https://acme.zoom.us/j/123?pwd=x', 'ORGANIZER;CN="Ada L":mailto:ada@example.com',
  'BEGIN:VALARM', 'TRIGGER:-PT10M', 'SUMMARY:alarm text', 'END:VALARM', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:gone@x', 'DTSTART:20261112T100000Z', 'STATUS:CANCELLED', 'SUMMARY:Cancelled', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:allday@x', 'DTSTART;VALUE=DATE:20261113', 'DTEND;VALUE=DATE:20261114', 'SUMMARY:Off', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:long@x', 'DTSTART:20261112T120000Z', 'DTEND:20261112T130000Z', 'SUMMARY:A very long title that is fold',
  ' ed onto two lines', 'LOCATION:Room 4', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n')

describe('calendar', () => {
  const from = new Date('2026-11-09T00:00:00Z')
  const to = new Date('2026-11-30T00:00:00Z')

  it('unfolds lines and reads times', () => {
    expect(unfold('A:b\r\n c\r\nD:e')).toEqual(['A:bc', 'D:e'])
    expect(parseTime('20261110T093000Z')?.date.toISOString()).toBe('2026-11-10T09:30:00.000Z')
    expect(parseTime('20261113', { VALUE: 'DATE' })?.allDay).toBe(true)
    expect(parseTime('garbage')).toBeUndefined()
  })

  it('expands weekly rules, skips EXDATEs, cancelled events and alarms, and finds the join link', () => {
    const list = meetingsFrom(ICS, from, to)
    const review = list.filter((m) => m.uid === 'weekly@x')
    expect(review.map((m) => m.start)).toEqual(['2026-11-09T15:00:00.000Z', '2026-11-16T15:00:00.000Z', '2026-11-18T15:00:00.000Z'])
    expect(review[0]).toMatchObject({ title: 'Design review, weekly', joinUrl: 'https://acme.zoom.us/j/123?pwd=x', organizer: 'Ada L' })
    expect(new Set(review.map((m) => m.id)).size).toBe(3)
    expect(list.some((m) => m.title === 'Cancelled')).toBe(false)
    expect(list.find((m) => m.uid === 'allday@x')?.allDay).toBe(true)
    expect(list.find((m) => m.uid === 'long@x')?.title).toBe('A very long title that is folded onto two lines')
    expect(list.map((m) => m.start)).toEqual([...list.map((m) => m.start)].sort())
  })

  it('expands daily rules until UNTIL and keeps a meeting in progress', () => {
    const start = new Date('2026-11-09T08:00:00Z')
    expect(occurrences(start, 'FREQ=DAILY;INTERVAL=2;UNTIL=20261115T235959Z', new Set(), from, to)).toHaveLength(4)
    const now = new Date('2026-11-09T15:10:00Z')
    expect(meetingsFrom(ICS, now, to)[0]?.start).toBe('2026-11-09T15:00:00.000Z')
  })

  it('prefers a meeting service link and strips trailing punctuation', () => {
    expect(joinUrlOf('see https://example.com/doc and https://teams.microsoft.com/l/meetup-join/abc).')).toBe('https://teams.microsoft.com/l/meetup-join/abc')
    expect(joinUrlOf('nothing here')).toBeUndefined()
  })

  it('reads an .ics file and refuses other files', async () => {
    const dir = await tempDir('formrec-ics-')
    await writeFile(path.join(dir, 'cal.ics'), ICS)
    await writeFile(path.join(dir, 'notes.txt'), 'BEGIN:VCALENDAR')
    expect(await readCalendar({ file: path.join(dir, 'cal.ics') })).toContain('BEGIN:VEVENT')
    await expect(readCalendar({ file: path.join(dir, 'notes.txt') })).rejects.toThrow('.ics')
  })
})

describe('webhook deliveries', () => {
  const hook = { id: 'wh-000000000000', label: 'x', secret: 's'.repeat(24), events: ['saved' as const], created: '' }

  it('signs "<timestamp>.<body>" and rejects old or altered deliveries', () => {
    const sig = sign(hook.secret, '1000', '{"a":1}')
    expect(sig).toMatch(/^sha256=[a-f0-9]{64}$/)
    expect(verify(hook.secret, '1000', '{"a":1}', sig, 1100)).toBe(true)
    expect(verify(hook.secret, '1000', '{"a":2}', sig, 1100)).toBe(false)
    expect(verify(hook.secret, '1000', '{"a":1}', sig, 2000)).toBe(false)
  })

  it('retries 5xx and unreachable receivers, then gives up; keeps one delivery id', async () => {
    const fake = await fakeServices()
    fake.on('POST /retry', [{ status: 503 }, { status: 429 }, { status: 200 }])
    const waits: number[] = []
    const sleep = async (ms: number) => { waits.push(ms) }
    const ok = await deliver({ ...hook, url: `${fake.base}/retry` }, 'saved', { a: 1 }, { delays: [10, 20, 30], sleep })
    expect(ok).toMatchObject({ ok: true, attempts: 3, status: 200 })
    expect(waits).toEqual([10, 20])
    expect(new Set(fake.seen.map((s) => s.headers['x-formrec-delivery'])).size).toBe(1)
    fake.on('POST /bad', { status: 400 })
    const bad = await deliver({ ...hook, url: `${fake.base}/bad` }, 'saved', {}, { delays: [1, 1, 1], sleep })
    expect(bad).toMatchObject({ ok: false, attempts: 1, status: 400 })
    fake.on('POST /down', { status: 500 })
    const down = await deliver({ ...hook, url: `${fake.base}/down` }, 'saved', {}, { delays: [1, 1, 1], sleep })
    expect(down).toMatchObject({ ok: false, attempts: 4 })
    await fake.close()
    const gone = await deliver({ ...hook, url: `${fake.base}/down` }, 'saved', {}, { delays: [1], sleep })
    expect(gone).toMatchObject({ ok: false, attempts: 2 })
    expect(gone.detail).toContain('could not reach')
  })

  it('does not follow redirects and refuses http to other computers', async () => {
    const fake = await fakeServices()
    fake.on('POST /moved', (s) => ({ status: 302, text: s.method }))
    expect((await send({ url: `${fake.base}/moved`, body: 'x' })).status).toBe(302)
    expect(fake.seen).toHaveLength(1)
    await fake.close()
    await expect(send({ url: 'http://example.com/' })).rejects.toThrow('refused')
    expect(outgoingUrl('https://user:pw@example.com/')).toBe(false)
    expect(outgoingUrl('file:///etc/passwd')).toBe(false)
  })
})

describe('CTA presets', () => {
  it('checks scheduling links against their service', () => {
    expect(CTA_PRESETS.length).toBeGreaterThanOrEqual(5)
    expect(checkCtaLink('https://calendly.com/ada/30min')).toMatchObject({ ok: true, preset: { id: 'calendly' } })
    expect(checkCtaLink('http://calendly.com/ada').ok).toBe(false)
    expect(checkCtaLink('https://calendly.com/').ok).toBe(false)
    expect(checkCtaLink('https://evil.example/calendly.com', 'calendly').ok).toBe(false)
    expect(checkCtaLink('https://calendly.com.evil.example/x', 'calendly').ok).toBe(false)
    expect(ctaFromPreset('cal-com', 'https://cal.com/ada/intro')).toEqual({ label: 'Book a call', url: 'https://cal.com/ada/intro', preset: 'cal-com' })
    expect(() => ctaFromPreset('calendly', 'javascript:alert(1)')).toThrow()
  })
})

const subject: Subject = {
  id: 'r', title: '<@U123> hi *bold* [x](y)', summary: 'sum', link: 'https://v.example/r/', local: false, poster: 'https://v.example/r/poster.png',
  durationMs: 3_725_000, createdAt: '2026-11-10T00:00:00Z', chapters: [{ title: 'Start', startMs: 0 }], ai: {},
}

describe('messages and links', () => {
  it('escapes Slack control characters so a title cannot mention or link', () => {
    expect(slackEscape('<@U1> & <!here>')).toBe('&lt;@U1&gt; &amp; &lt;!here&gt;')
    const msg = slackMessage(subject, { previews: true }) as { blocks: { text?: { text: string } }[] }
    expect(msg.blocks[0]!.text!.text).toContain('&lt;@U123&gt;')
    expect(msg.blocks[0]!.text!.text).toContain('1:02:05')
  })

  it('escapes Markdown in a rich link, keeps mailto short and hints secrets', () => {
    expect(richLinkMarkdown(subject)).toContain('\\[x\\]\\(y\\)')
    expect(mailto({ ...subject, summary: 'x'.repeat(10_000) }).length).toBeLessThan(6000)
    expect(hint('token', 'abcdefghijkl')).toBe('...ijkl')
    expect(hint('token', 'short')).toBe('...')
    expect(hint('webhookUrl', 'https://hooks.slack.com/services/T/B/secret')).toBe('hooks.slack.com/...')
  })
})

describe('client logic', () => {
  const t = {
    link: 'https://v/r', local: false, mailto: 'mailto:?x', gmail: 'https://mail.google.com/x', social: { linkedin: 'https://l', x: 'https://x', facebook: 'https://f' },
    newIssue: { github: 'https://github.com/a/b/issues/new', linear: 'https://linear.app/new' }, richLink: { html: '<a>', markdown: '[a](b)', text: 'a b' },
    connected: { slack: true, teams: false, github: true, 'github-token': false, linear: false },
  }
  it('plans each Send to item from what is connected', () => {
    expect(plan('slack', t)).toEqual({ kind: 'api', to: 'slack' })
    expect(plan('teams', t).kind).toBe('missing')
    expect(plan('github', t)).toEqual({ kind: 'open', url: 'https://github.com/a/b/issues/new' })
    expect(plan('github', { ...t, connected: { ...t.connected, 'github-token': true } })).toEqual({ kind: 'api', to: 'github' })
    expect(plan('linear', t)).toEqual({ kind: 'open', url: 'https://linear.app/new' })
    expect(plan('jira', t).kind).toBe('missing')
    expect(plan('copy-rich', t)).toEqual({ kind: 'copy', text: 'a b', html: '<a>' })
    expect(plan('page-md', t)).toEqual({ kind: 'download', format: 'md' })
  })

  it('says how soon a meeting is and which reminders are due', () => {
    const now = Date.parse('2026-11-10T09:00:00Z')
    expect(soon('2026-11-10T09:05:00Z', '2026-11-10T09:30:00Z', now)).toBe('in 5 min')
    expect(soon('2026-11-10T08:55:00Z', '2026-11-10T09:30:00Z', now)).toBe('now')
    expect(soon('2026-11-10T12:00:00Z', '2026-11-10T13:00:00Z', now)).toBe('in 3 h')
    const m = (id: string, start: string, allDay = false) => ({ id, title: id, start, end: start, allDay, record: '' })
    const list = [m('a', '2026-11-10T09:01:30Z'), m('b', '2026-11-10T09:10:00Z'), m('c', '2026-11-10T08:58:00Z'), m('d', '2026-11-10T09:00:00Z', true)]
    expect(due(list, 2, new Set(), now).map((x) => x.id)).toEqual(['a'])
    expect(due(list, 2, new Set(['a']), now)).toEqual([])
  })
})

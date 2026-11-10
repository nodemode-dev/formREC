/**
 * The meetings feature's pure parts: auto-record rules over sample events, meeting detection (window lists and links),
 * the guest join addresses, the consent message, iCalendar attendees, the recap document, and the mail seam (with
 * src/mail absent, present but not set up, and present and set up).
 */
import { describe, expect, it } from 'vitest'
import { meetingsFrom } from '../src/features/integrations/calendar.js'
import { fromGoogle, fromGraph, type CalendarMeeting } from '../src/features/meetings/calendars.js'
import { consentInfo, consentMessage } from '../src/features/meetings/consent.js'
import { answerNow, detectedApps, parseTabLines, parseWmctrl, productOfUrl, productOfWindow } from '../src/features/meetings/detect.js'
import { zoomWebClient } from '../src/features/meetings/joiners.js'
import { closeChapters, httpsOrLoopback } from '../src/features/meetings/notetaker.js'
import { mailConfigured, mailSeam, recapDocument, setMailModule } from '../src/features/meetings/recap.js'
import { decide, isInternal, isOneToOne, ownerDomains } from '../src/features/meetings/rules.js'
import { DEFAULT_SETTINGS, SettingsPatchSchema } from '../src/features/meetings/settings.js'

const meeting = (id: string, attendees?: string[], extra: Partial<CalendarMeeting> = {}): CalendarMeeting => ({
  id: `m-${id.padStart(16, '0')}`, uid: id, title: id, start: '2026-11-10T10:00:00.000Z', end: '2026-11-10T10:30:00.000Z', allDay: false, record: '#', source: 'google', attendees, ...extra,
})

describe('auto-record rules', () => {
  const domains = new Set(['acme.com'])
  const sample = {
    team: meeting('1', ['me@acme.com', 'ada@acme.com', 'bob@acme.com']),
    oneOnOne: meeting('2', ['me@acme.com', 'ada@acme.com']),
    external: meeting('3', ['me@acme.com', 'ada@acme.com', 'dan@client.org']),
    plain: meeting('4', undefined),
    allDay: meeting('5', ['me@acme.com', 'ada@acme.com', 'bob@acme.com'], { allDay: true }),
  }
  const record = (rule: 'all' | 'internal' | 'internal-no-1on1' | 'manual', overrides = {}) =>
    Object.fromEntries(Object.entries(sample).map(([k, m]) => [k, decide(m, { rule, overrides }, domains).record]))

  it('records all, internal, internal without one-to-ones, or only the toggled meetings', () => {
    expect(record('all')).toEqual({ team: true, oneOnOne: true, external: true, plain: true, allDay: false })
    expect(record('internal')).toEqual({ team: true, oneOnOne: true, external: false, plain: false, allDay: false })
    expect(record('internal-no-1on1')).toEqual({ team: true, oneOnOne: false, external: false, plain: false, allDay: false })
    expect(record('manual')).toEqual({ team: false, oneOnOne: false, external: false, plain: false, allDay: false })
  })

  it("lets the person's toggle beat the rule", () => {
    expect(decide(sample.external, { rule: 'internal', overrides: { [sample.external.id]: true } }, domains)).toEqual({ record: true, why: 'toggle' })
    expect(decide(sample.team, { rule: 'all', overrides: { [sample.team.id]: false } }, domains)).toEqual({ record: false, why: 'toggle' })
  })

  it('finds the owner domains from settings and from the calendar', () => {
    const d = ownerDomains({ internalDomains: ['Example.org'] }, [meeting('9', ['a@acme.com'], { self: 'me@acme.com' })], ['me@contoso.com'])
    expect([...d].sort()).toEqual(['acme.com', 'contoso.com', 'example.org'])
    expect(isInternal(sample.team, new Set())).toBe(false)
    expect(isOneToOne(sample.oneOnOne)).toBe(true)
  })

  it('maps Google and Graph events to meetings', () => {
    const g = fromGoogle({ id: 'e1', summary: 'Sync', start: { dateTime: '2026-11-10T10:00:00Z' }, end: { dateTime: '2026-11-10T10:30:00Z' }, attendees: [{ email: 'A@acme.com', self: true }, { email: 'b@acme.com' }], organizer: { email: 'a@acme.com' } })!
    expect(g).toMatchObject({ title: 'Sync', attendees: ['a@acme.com', 'b@acme.com'], self: 'a@acme.com', allDay: false })
    expect(g.id).toMatch(/^m-[a-f0-9]{16}$/)
    expect(fromGoogle({ id: 'e2', summary: 'Holiday', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } })!.allDay).toBe(true)
    expect(fromGoogle({ id: 'e3', status: 'cancelled', start: { dateTime: '2026-11-10T10:00:00Z' } })).toBeUndefined()
    const m = fromGraph({ id: 'x', subject: 'Plan', start: { dateTime: '2026-11-10T10:00:00.0000000' }, end: { dateTime: '2026-11-10T11:00:00.0000000' } })!
    expect(m.start).toBe('2026-11-10T10:00:00.000Z')
    expect(fromGraph({ id: 'y', isCancelled: true, start: { dateTime: '2026-11-10T10:00:00.0000000' } })).toBeUndefined()
  })

  it('reads attendees from an iCalendar event', () => {
    const ics = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:a', 'DTSTART:20261110T100000Z', 'DTEND:20261110T103000Z', 'SUMMARY:Sync', 'ORGANIZER;CN=Ada:mailto:Ada@acme.com', 'ATTENDEE;CN=Bob:mailto:bob@acme.com', 'ATTENDEE:mailto:ada@acme.com', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
    const [m] = meetingsFrom(ics, new Date('2026-11-10T00:00:00Z'), new Date('2026-11-11T00:00:00Z'))
    expect(m!.attendees).toEqual(['bob@acme.com', 'ada@acme.com'])
  })

  it('validates settings changes', () => {
    expect(SettingsPatchSchema.safeParse({ rule: 'sometimes' }).success).toBe(false)
    expect(SettingsPatchSchema.safeParse({ unknown: 1 }).success).toBe(false)
    expect(DEFAULT_SETTINGS.rule).toBe('manual')
    expect(DEFAULT_SETTINGS.notetaker.name).toBe('FormRec Notetaker (recording)')
    expect(DEFAULT_SETTINGS.consent.notice).toBe(true)
  })
})

describe('meeting detection', () => {
  it('knows a product by its link', () => {
    expect(productOfUrl('https://acme.zoom.us/j/123')).toBe('zoom')
    expect(productOfUrl('https://meet.google.com/abc-defg-hij')).toBe('meet')
    expect(productOfUrl('https://teams.microsoft.com/l/meetup-join/x')).toBe('teams')
    expect(productOfUrl('https://evil.example/zoom.us')).toBeUndefined()
    expect(productOfUrl('nonsense')).toBeUndefined()
  })

  it('knows a meeting app by process and window title', () => {
    expect(productOfWindow({ process: 'zoom.us', title: 'Zoom Meeting' })).toBe('zoom')
    expect(productOfWindow({ process: 'Zoom.exe', title: 'Zoom Meeting' })).toBe('zoom')
    expect(productOfWindow({ process: 'ms-teams', title: 'Standup | Microsoft Teams meeting' })).toBe('teams')
    expect(productOfWindow({ process: 'chrome', title: 'Meet - abc-defg-hij - Google Chrome' })).toBe('meet')
    expect(productOfWindow({ process: 'chrome', title: 'Zoom Meeting - Google Chrome' })).toBe('zoom')
    expect(productOfWindow({ process: 'code', title: 'meeting-notes.md - Visual Studio Code' })).toBeUndefined()
    expect(productOfWindow({ process: 'zoom.us', title: 'Zoom Workplace' })).toBeUndefined()
  })

  it('parses window lists from wmctrl, macOS and Windows scripts', () => {
    const wm = '0x04000003  0 4242 host Meet - abc-defg-hij - Google Chrome\n0x04200004 -1 99 host Desktop\n'
    expect(parseWmctrl(wm, (pid) => (pid === '4242' ? 'chrome' : 'gnome'))).toEqual([{ process: 'chrome', title: 'Meet - abc-defg-hij - Google Chrome' }, { process: 'gnome', title: 'Desktop' }])
    expect(parseTabLines('zoom.us\tZoom Meeting\r\nFinder\t\nSlack\tHuddle\n')).toEqual([{ process: 'zoom.us', title: 'Zoom Meeting' }, { process: 'Slack', title: 'Huddle' }])
    expect(detectedApps(parseTabLines('zoom.us\tZoom Meeting\nSlack\tHuddle'))).toHaveLength(1)
  })

  it('offers recording for a meeting on now with its app open, or by link alone when windows cannot be listed', () => {
    const now = new Date('2026-11-10T10:10:00Z')
    const on = meeting('a', ['x@acme.com'], { joinUrl: 'https://acme.zoom.us/j/123456789' })
    const later = meeting('b', [], { joinUrl: 'https://meet.google.com/abc-defg-hij', start: '2026-11-10T12:00:00.000Z', end: '2026-11-10T12:30:00.000Z' })
    const zoomOpen = { available: true, windows: [{ process: 'zoom.us', title: 'Zoom Meeting' }] }
    expect(answerNow([on, later], zoomOpen, now)).toMatchObject({ offer: true, product: 'zoom', app: { product: 'zoom' } })
    expect(answerNow([on, later], { available: true, windows: [] }, now).offer).toBe(false)
    expect(answerNow([on, later], { available: false, windows: [], reason: 'no tool' }, now)).toMatchObject({ offer: true, windows: false, meeting: { id: on.id } })
    expect(answerNow([later], { available: true, windows: [] }, now).offer).toBe(false)
    // An app with no calendar event is still worth offering (an ad hoc call).
    expect(answerNow([], zoomOpen, now)).toMatchObject({ offer: true, meeting: undefined })
  })
})

describe('notetaker helpers', () => {
  it('turns a Zoom invitation link into the web client join page', () => {
    expect(zoomWebClient('https://acme.zoom.us/j/123456789?pwd=abcDEF')).toBe('https://acme.zoom.us/wc/join/123456789?pwd=abcDEF')
    expect(zoomWebClient('https://zoom.us/wc/join/123456789')).toBe('https://zoom.us/wc/join/123456789')
    expect(zoomWebClient('https://meet.google.com/abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij')
  })

  it('accepts https meeting links and http only on this computer', () => {
    expect(httpsOrLoopback('https://meet.google.com/abc-defg-hij').hostname).toBe('meet.google.com')
    expect(httpsOrLoopback('http://127.0.0.1:9000/m').port).toBe('9000')
    expect(() => httpsOrLoopback('http://example.com/m')).toThrow(/https/)
    expect(() => httpsOrLoopback('https://user:pw@example.com/m')).toThrow(/user name/)
    expect(() => httpsOrLoopback('javascript:alert(1)')).toThrow()
  })

  it('closes each chapter where the next begins', () => {
    const c = (stepId: string, startMs: number) => ({ stepId, title: stepId, say: '', startMs, endMs: startMs, code: [] })
    expect(closeChapters([c('a', 0), c('b', 500), c('c', 900)], 2000).map((x) => [x.startMs, x.endMs])).toEqual([[0, 500], [500, 900], [900, 2000]])
  })
})

describe('consent and the recap', () => {
  it('fills the consent message and tells the person what recording means', () => {
    expect(consentMessage('Recording by {owner}.', 'ada')).toBe('Recording by ada.')
    const info = consentInfo(DEFAULT_SETTINGS, 'ada')
    expect(info.notice).toBe(true)
    expect(info.message).toContain("ada's computer")
    expect(info.points.join(' ')).toMatch(/Recording indicator/)
  })

  it('writes the recap document with attendees and the link', () => {
    const doc = recapDocument({ title: 'Sync', createdAt: '2026-11-10T10:00:00Z', durationMs: 31 * 60_000 }, { meetings: 1, via: 'notetaker', title: 'Sync', attendees: ['a@acme.com'], startedAt: 'x', consent: { posted: true }, product: 'Zoom', notetakerName: 'FormRec Notetaker (recording)' }, { notes: '# Sync: notes\n\n## Recap\nWe agreed.\n\n## Action items\n- [ ] Ship', summary: 's' }, 'http://127.0.0.1:1/#/f/x')
    expect(doc).toMatch(/^# Sync: meeting recap/)
    expect(doc).toContain('Attendees: a@acme.com')
    expect(doc).toContain('## Action items')
    expect(doc).toContain('31 min, Zoom, recorded by FormRec Notetaker (recording)')
    expect(doc).not.toMatch(/# Sync: notes/)
  })
})

describe('the mail seam', () => {
  it('says plainly when src/mail is missing or not set up, and sends when it is', async () => {
    setMailModule(null)
    const absent = await mailSeam('/tmp/none')
    if (!absent.ok) expect(absent.reason).toMatch(/src\/mail is missing/)
    setMailModule({ mailStatus: () => ({ configured: false }), sendMail: async () => ({ id: '1', via: 'smtp' }) })
    expect(await mailSeam('/tmp/none')).toMatchObject({ ok: false, reason: expect.stringMatching(/mail is not set up/) })
    setMailModule({ mailStatus: async () => ({ via: 'gmail' }), sendMail: async (_d, m) => ({ id: m.subject, via: 'gmail' }) })
    const ready = await mailSeam('/tmp/none')
    expect(ready.ok).toBe(true)
    if (ready.ok) expect(await ready.send({ to: ['a@b.co'], subject: 'S', text: 't' })).toEqual({ id: 'S', via: 'gmail' })
    expect([mailConfigured(undefined), mailConfigured({ configured: true }), mailConfigured({ ready: true }), mailConfigured({ via: 'smtp' }), mailConfigured({})]).toEqual([false, true, true, true, false])
    setMailModule(null)
  })
})

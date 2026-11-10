/**
 * Auto-record rules, after Loom AI for Meetings' choices: all meetings, only internal meetings (every attendee on one of
 * the owner's email domains), internal meetings without one-to-ones, or none unless the person toggles one. A person's
 * toggle on a single meeting always wins. A meeting with no attendee list (a plain iCalendar event) cannot be shown to be
 * internal, so the internal rules leave it out rather than guess.
 */
import type { CalendarMeeting } from './calendars.js'
import type { Rule, Settings } from './settings.js'

export const RULE_LABELS: Record<Rule, string> = {
  all: 'All meetings',
  internal: 'Internal meetings only',
  'internal-no-1on1': 'Internal meetings without one-to-ones',
  manual: 'Only the meetings I choose',
}

export const domainOf = (email: string): string => email.slice(email.lastIndexOf('@') + 1).toLowerCase()

/** The owner's domains: the ones set in Settings plus the domain of each address the calendars know as the owner's. */
export function ownerDomains(settings: Pick<Settings, 'internalDomains'>, meetings: readonly CalendarMeeting[], accountEmails: readonly (string | undefined)[] = []): Set<string> {
  const out = new Set(settings.internalDomains.map((d) => d.toLowerCase()))
  for (const e of [...accountEmails, ...meetings.map((m) => m.self)]) if (e?.includes('@')) out.add(domainOf(e))
  return out
}

export function isInternal(m: Pick<CalendarMeeting, 'attendees'>, domains: ReadonlySet<string>): boolean {
  if (!m.attendees || m.attendees.length === 0 || domains.size === 0) return false
  return m.attendees.every((a) => domains.has(domainOf(a)))
}

/** Exactly two people: the owner and one other. */
export function isOneToOne(m: Pick<CalendarMeeting, 'attendees'>): boolean {
  return (m.attendees?.length ?? 0) === 2
}

export interface Decision { record: boolean; why: 'toggle' | 'rule' | 'none' }

export function decide(m: CalendarMeeting, settings: Pick<Settings, 'rule' | 'overrides'>, domains: ReadonlySet<string>): Decision {
  const override = settings.overrides[m.id]
  if (override !== undefined) return { record: override, why: 'toggle' }
  if (m.allDay) return { record: false, why: 'none' }
  const yes = settings.rule === 'all'
    || (settings.rule === 'internal' && isInternal(m, domains))
    || (settings.rule === 'internal-no-1on1' && isInternal(m, domains) && !isOneToOne(m))
  return { record: yes, why: yes ? 'rule' : 'none' }
}

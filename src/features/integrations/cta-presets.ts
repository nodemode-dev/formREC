/**
 * Call-to-action presets for scheduling links (R4-74: Loom's Calendly CTA). The engage feature's CTA editor offers
 * these as templates: the person picks one, pastes their link, and the preset checks it and fills the button text.
 * Plain data and pure functions, no I/O, so the client can use the same list (GET /api/integrations/cta-presets).
 */

export interface CtaPreset {
  id: string
  /** The service, as people know it. */
  label: string
  /** The button's default text. */
  buttonText: string
  /** An example link shown as the field's placeholder. */
  placeholder: string
  /** Host names a link of this kind may have (exact, or a subdomain of one). */
  hosts: readonly string[]
}

export const CTA_PRESETS: readonly CtaPreset[] = [
  { id: 'calendly', label: 'Calendly', buttonText: 'Book a time', placeholder: 'https://calendly.com/you/30min', hosts: ['calendly.com'] },
  { id: 'cal-com', label: 'Cal.com', buttonText: 'Book a call', placeholder: 'https://cal.com/you/30min', hosts: ['cal.com'] },
  { id: 'google-calendar', label: 'Google Calendar booking page', buttonText: 'Book a time', placeholder: 'https://calendar.app.google/abc123', hosts: ['calendar.app.google', 'calendar.google.com'] },
  { id: 'microsoft-bookings', label: 'Microsoft Bookings', buttonText: 'Book a meeting', placeholder: 'https://outlook.office.com/bookwithme/user/abc', hosts: ['outlook.office.com', 'outlook.office365.com', 'outlook.live.com'] },
  { id: 'hubspot-meetings', label: 'HubSpot meetings', buttonText: 'Schedule a meeting', placeholder: 'https://meetings.hubspot.com/you', hosts: ['meetings.hubspot.com', 'meetings-eu1.hubspot.com'] },
  { id: 'savvycal', label: 'SavvyCal', buttonText: 'Find a time', placeholder: 'https://savvycal.com/you/chat', hosts: ['savvycal.com'] },
  { id: 'zcal', label: 'zcal', buttonText: 'Book a time', placeholder: 'https://zcal.co/you/30min', hosts: ['zcal.co'] },
  { id: 'tidycal', label: 'TidyCal', buttonText: 'Book a time', placeholder: 'https://tidycal.com/you/30-minute-meeting', hosts: ['tidycal.com'] },
]

export interface CtaCheck {
  ok: boolean
  preset?: CtaPreset
  /** The link, normalised (https, no credentials), when ok. */
  url?: string
  reason?: string
}

/** Check a link against a preset (or find the preset it belongs to when `presetId` is left out). */
export function checkCtaLink(link: string, presetId?: string): CtaCheck {
  let url: URL
  try {
    url = new URL(link.trim())
  } catch {
    return { ok: false, reason: 'that is not a link' }
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'scheduling links must be https' }
  if (url.username || url.password) return { ok: false, reason: 'the link must not carry a name or password' }
  const host = url.hostname.toLowerCase()
  const matches = (p: CtaPreset) => p.hosts.some((h) => host === h || host.endsWith(`.${h}`))
  const preset = presetId ? CTA_PRESETS.find((p) => p.id === presetId) : CTA_PRESETS.find(matches)
  if (!preset) return { ok: false, reason: presetId ? `no preset ${presetId}` : 'not a scheduling link FormRec knows' }
  if (!matches(preset)) return { ok: false, preset, reason: `a ${preset.label} link is on ${preset.hosts.join(' or ')}` }
  if (url.pathname === '/' || url.pathname === '') return { ok: false, preset, reason: `that is ${preset.label}'s home page, not your booking page` }
  return { ok: true, preset, url: url.toString() }
}

/** A CTA the engage feature can save as is: label, link, and the preset it came from. */
export function ctaFromPreset(presetId: string, link: string, buttonText?: string): { label: string; url: string; preset: string } {
  const check = checkCtaLink(link, presetId)
  if (!check.ok || !check.url || !check.preset) throw new Error(check.reason ?? 'not a valid link')
  return { label: (buttonText?.trim() || check.preset.buttonText).slice(0, 60), url: check.url, preset: check.preset.id }
}

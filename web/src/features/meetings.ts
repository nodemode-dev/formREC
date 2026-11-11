/**
 * The meetings feature's client side, registered through ./registry.ts when this module loads:
 * - the #/meetings view (../meetings-view.ts) and Settings, Meetings (../meetings-settings.ts);
 * - the Meeting take's consent step: the studio's Record button asks first (../meetings-offer.ts) when Settings, Meetings
 *   has "Show a notice" on, the Recording indicator shows while the take records, and the take stops when the meeting
 *   ends or the person leaves; after saving, the recording is marked as a meeting (POST /api/meetings/recordings/:id) so
 *   its recap is made;
 * - the in-progress offer (a meeting is on and its app is open: record it, or send the notetaker);
 * - a command to open Meetings.
 */
import { commands, settingsSections, studioPlugins, viewRoutes } from './registry.js'
import { meetingsView } from '../meetings-view.js'
import { meetingsSettings } from '../meetings-settings.js'
import { askConsent, acknowledge, showIndicator, startOffers, startWatching, stopWatching, wasAcknowledged } from '../meetings-offer.js'
import { meetings } from '../meetings-api.js'
import { icon } from '../view-kit.js'
import { isMeetingLayout, meetingIdOfHash } from '../meetings-logic.js'

viewRoutes.add({ id: 'meetings', pattern: /^\/meetings$/, title: 'Meetings', view: () => meetingsView() })

settingsSections.add({ id: 'meetings', title: 'Meetings', order: 61, icon: () => icon('users', 16), render: meetingsSettings })

commands.add({ id: 'meetings.open', label: 'Meetings: open the meetings list', run: () => { location.hash = '#/meetings' } })

let noticeShown = false

// The consent step: in capture phase, before the studio sees the click on Record in a Meeting take.
document.addEventListener('click', (e) => {
  const target = e.target instanceof Element ? e.target.closest('[data-studio-action="record"]') : null
  if (!target || !isMeetingLayout(location.hash) || wasAcknowledged()) return
  e.preventDefault()
  e.stopImmediatePropagation()
  void meetings.consent().then(async (consent) => {
    if (consent.notice) {
      if (!(await askConsent(consent))) return
      noticeShown = true
    }
    acknowledge()
    ;(target as HTMLElement).click()
  }).catch(() => { acknowledge(); (target as HTMLElement).click() })
}, true)

studioPlugins.add({
  id: 'meetings',
  order: 90,
  onState(state, _ctx, savedId) {
    const meetingTake = isMeetingLayout(location.hash)
    if (state === 'recording' && meetingTake) { showIndicator(true); startWatching() }
    if (state === 'paused' && meetingTake) showIndicator(true, 'this computer, paused')
    if (state === 'stopped') { showIndicator(false); stopWatching() }
    if (state === 'saved' && savedId && meetingTake) {
      const id = meetingIdOfHash(location.hash)
      void meetings.view().then((v) => {
        const m = v.meetings.find((x) => x.id === id)
        return meetings.mark_recording(savedId, { title: m?.title ?? 'Meeting', link: m?.joinUrl, attendees: m?.attendees, meetingId: id, organizer: m?.organizer, noticeShown })
      }).catch(() => undefined)
    }
  },
})

startOffers()

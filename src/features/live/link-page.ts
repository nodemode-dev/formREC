/**
 * The page at /l/<liveId>: a live picture in the share page's own frame (the same tokens, the same slot, picture and
 * bar sizes, share.css), with everything it can say already in the first frame so nothing moves when the state changes:
 * the notes for waiting, connecting, paused and ended are all drawn and the page's state attribute picks one. The
 * client (web/src/live-view.ts) plays the HLS and keeps the state in step; the bar is the app player's
 * (player-controls.ts) in its live form: play, mute and volume, picture in picture, full screen, no seeking.
 */
import { esc, jsonScript } from '../share/page.js'

export type LiveViewState = 'waiting' | 'connecting' | 'live' | 'paused' | 'ended' | 'unsupported'

export interface LiveViewOptions {
  liveId: string
  title: string
  brandName: string
  logo?: string
  accent?: string
  state: LiveViewState
  /** Where a viewer goes when the live ends and the recording is shared with them. */
  next?: string
}

const SAYS: Record<LiveViewState, string> = {
  waiting: 'Waiting for the host to start',
  connecting: 'Connecting to the live picture',
  live: '',
  paused: 'Paused by the host',
  ended: 'This live has ended',
  unsupported: 'This browser cannot play the live picture. Open this link in Chrome, Edge, Safari or another browser that plays H.264 video.',
}

export function liveBody(o: LiveViewOptions): string {
  const accent = o.accent && /^#[0-9a-fA-F]{6}$/.test(o.accent) ? ` data-accent="${o.accent}"` : ''
  const logo = o.logo ? `<img class="sv-logo" src="${esc(o.logo)}" width="28" height="28" alt="">` : ''
  const says = (Object.keys(SAYS) as LiveViewState[]).filter((s) => SAYS[s] !== '').map((s) => `<span class="lv-say" data-lv-say="${s}">${esc(SAYS[s])}</span>`).join('')
  return `<main class="sv lv" data-live-view data-lv="${o.state}"${accent}>
<header class="sv-head" data-sv-head>
<div class="sv-brand">${logo}<span class="sv-brand-name">${esc(o.brandName)}</span></div>
<div class="sv-titles"><h1 class="sv-title" data-lv-title>${esc(o.title)}</h1><p class="sv-meta"><span class="lv-badge" data-lv-badge><span class="lv-dot" aria-hidden="true"></span><span class="lv-badge-live">Live</span><span class="lv-badge-ended">Ended</span></span></p></div>
<div class="sv-head-actions"></div>
</header>
<div class="sv-slot" data-lv-slot>
<div class="sv-spacer" aria-hidden="true"></div>
<div class="sv-frame" data-lv-frame data-pc-frame>
<div class="sv-stage" data-lv-stage>
<video class="sv-video" data-lv-video playsinline muted></video>
<div class="lv-note" data-lv-note role="status" aria-live="polite">${says}</div>
</div>
<div class="rv-pc" data-lv-bar></div>
</div>
</div>
<footer class="sv-foot" data-sv-made>Made with FormREC, a local, open recorder</footer>
<script type="application/json" data-lv-boot>${jsonScript({ liveId: o.liveId, api: `/s-api/${o.liveId}/live/`, state: o.state, next: o.next ?? null })}</script>
</main>`
}

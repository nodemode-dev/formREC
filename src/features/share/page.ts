/**
 * The share page's HTML, rendered on the server from web/share.html so everything it shows is in the first frame:
 * the title, the summary, chapters, the transcript and the controls, with the picture's box reserved (zero layout
 * shift), and the Open Graph and oEmbed tags link previews read (R3-22, R3-23, R3-25). Every value is escaped; the
 * client (web/src/share-view.ts) only wires the controls, and fills the same skeleton in place for an encrypted export.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { timeParam } from './model.js'
import { ctaVisible, type ViewCta, type ViewData } from './content.js'

export type Mode = 'network' | 'embed' | 'static'
export type Gate = 'password' | 'people' | 'workspace' | 'denied' | 'email' | 'expired' | 'encrypted'

/** The ways this server lets a viewer sign in (viewer-auth.ts), and where to land afterwards. */
export interface SignInOptions {
  /** Email links are available (mail is set up). */
  email: boolean
  providers: { id: string; name: string }[]
  returnTo: string
}

/** The sign-in controls: an email field with its button, and one link button per configured provider. Always drawn whole. */
export function signInForms(s: SignInOptions): string {
  const email = s.email
    ? `<form class="sv-form" data-sv-form="signin-email" data-return="${esc(s.returnTo)}"><label class="sv-label">Email<input class="sv-input" data-sv-input="email" type="email" autocomplete="email" required maxlength="254"></label><button class="sv-btn is-primary" type="submit">Email me a link</button></form>`
    : ''
  const providers = s.providers.map((p) => `<a class="sv-btn sv-provider" data-sv-provider="${esc(p.id)}" href="/s-api/auth/oidc/${esc(p.id)}/start?return=${encodeURIComponent(s.returnTo)}">Continue with ${esc(p.name)}</a>`).join('')
  return `${email}${providers ? `<div class="sv-providers" data-sv-providers>${providers}</div>` : ''}`
}

export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

/** JSON inside a script element: "<" is escaped so the text can never close the element. */
export function jsonScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replaceAll(String.fromCharCode(0x2028), '\\u2028').replaceAll(String.fromCharCode(0x2029), '\\u2029')
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`
}

const ICON: Record<string, string> = {
  play: '<path d="M8 5.5v13l10-6.5z" fill="currentColor"/>',
  pause: '<path d="M9 6v12M15 6v12"/>',
  volume: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 9a4 4 0 0 1 0 6"/>',
  cc: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 10.5a2 2 0 1 0 0 3M16 10.5a2 2 0 1 0 0 3"/>',
  theatre: '<rect x="3" y="6" width="18" height="12" rx="1.5"/>',
  pip: '<rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="7" height="6" rx="1" fill="currentColor"/>',
  full: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
  later: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  chapters: '<path d="M9 6h11M9 12h11M9 18h11"/>',
}

export function svg(name: keyof typeof ICON, size = 16): string {
  return `<svg class="sv-ic" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`
}

let template: string | undefined
export async function loadTemplate(webDir: string): Promise<string> {
  template ??= await readFile(path.join(webDir, 'share.html'), 'utf8')
  return template
}

export interface Head {
  title: string
  description: string
  url?: string
  image?: string
  oembed?: string
  oembedXml?: string
  /** The embeddable player (/e/<id>) for Open Graph video tags and twitter:player; only where previews are allowed. */
  player?: { url: string; width: number; height: number }
  accent?: string
}

/**
 * Open Graph video tags (https://ogp.me/: og:video, og:video:secure_url, og:video:type, og:video:width and height; the
 * spec says og:video:url is og:video's own alias) and the twitter:player card, so Slack, Discord and Iframely
 * can play the embed. The player is an HTML page, so the type is text/html.
 */
function playerTags(p: Head['player']): string[] {
  if (!p) return []
  const secure = p.url.startsWith('https://')
  return [
    `<meta property="og:video" content="${esc(p.url)}">`,
    `<meta property="og:video:url" content="${esc(p.url)}">`,
    secure ? `<meta property="og:video:secure_url" content="${esc(p.url)}">` : '',
    '<meta property="og:video:type" content="text/html">',
    `<meta property="og:video:width" content="${p.width}">`,
    `<meta property="og:video:height" content="${p.height}">`,
    `<meta name="twitter:player" content="${esc(p.url)}">`,
    `<meta name="twitter:player:width" content="${p.width}">`,
    `<meta name="twitter:player:height" content="${p.height}">`,
  ]
}

export function headHtml(head: Head): string {
  const tags = [
    `<title>${esc(head.title)}</title>`,
    `<meta name="description" content="${esc(head.description)}">`,
    `<meta property="og:type" content="video.other">`,
    `<meta property="og:site_name" content="FormRec">`,
    `<meta property="og:title" content="${esc(head.title)}">`,
    `<meta property="og:description" content="${esc(head.description)}">`,
    `<meta name="twitter:card" content="${head.player && head.image ? 'player' : head.image ? 'summary_large_image' : 'summary'}">`,
    `<meta name="twitter:title" content="${esc(head.title)}">`,
    head.url ? `<meta property="og:url" content="${esc(head.url)}">` : '',
    head.image ? `<meta property="og:image" content="${esc(head.image)}">` : '',
    ...playerTags(head.player),
    head.oembed ? `<link rel="alternate" type="application/json+oembed" href="${esc(head.oembed)}" title="${esc(head.title)}">` : '',
    head.oembedXml ? `<link rel="alternate" type="text/xml+oembed" href="${esc(head.oembedXml)}" title="${esc(head.title)}">` : '',
  ]
  return tags.filter(Boolean).join('\n')
}

export interface PageOptions {
  mode: Mode
  assets: string
  /** Where media come from: '/s-api/<id>/media/' on the listener, 'media/' in an export. */
  media: string
  hideTitle?: boolean
  hideSpeed?: boolean
  /** Comments and reactions mount points (only when engage's widgets ship with this client). */
  engage?: boolean
  /** Where "Sign in to comment" goes, when the workspace's comment rules need a signed-in viewer who is not. */
  signInToComment?: string
  /** The signed-in viewer's email, shown with Sign out under the comments. */
  signedAs?: string
  logo?: string
  /** An encrypted export: the skeleton is rendered empty and hidden until the page decrypts it. */
  encrypted?: boolean
  posterFile?: string
  videoFile?: string
  downloadHref?: string
  /** Data the client reads (JSON in a script element). */
  boot: Record<string, unknown>
}

export function fill(tpl: string, head: Head, body: string, assets: string): string {
  return tpl.replace('<!--share:head-->', () => headHtml(head)).replace('<!--share:body-->', () => body).replaceAll('%ASSETS%', assets)
}

function styleFor(accent: string | undefined): string {
  // The accent is validated as #rrggbb by the settings schema; it is set as a data attribute the CSS cannot read, so
  // the page applies it from the boot data (no inline style, the CSP forbids them).
  return accent && /^#[0-9a-fA-F]{6}$/.test(accent) ? ` data-accent="${accent}"` : ''
}

/** A CTA's id and timing as data attributes the client reads (values are numbers or validated ids). */
export function ctaAttrs(c: ViewCta): string {
  return `${c.id ? ` data-sv-cta-id="${esc(c.id)}"` : ''} data-sv-cta-show="${c.show}"${c.show === 'window' ? ` data-sv-cta-start="${c.startMs ?? 0}" data-sv-cta-end="${c.endMs ?? 0}"` : ''}`
}

/**
 * The AI avatar's box over the picture (R2-45): in the first frame, labelled "AI avatar", absolutely placed where the
 * camera bubble would be, so the client only draws the face into it (share-view.js loads avatar-share.js when it is
 * there) and nothing moves. The voice is a file of its own; the client sets its source.
 */
export function avatarBox(d: ViewData, mediaBase: string): string {
  if (!d.avatar) return ''
  return `<div class="avatar-layer" data-avatar data-avatar-look="${esc(d.avatar.look === 'photo' ? 'classic' : d.avatar.look)}" data-avatar-shape="${esc(d.avatar.shape)}" data-sv-avatar-src="${esc(mediaBase)}" role="img" aria-label="AI avatar speaking an AI voice-over"><div class="avatar-face" data-avatar-face></div><span class="avatar-label" data-avatar-label>AI avatar</span><audio preload="none" data-avatar-voice></audio></div>
`
}

/**
 * The keystrokes layer's box over the picture (keycast): in the first frame, only when the owner turned it on for the
 * recording, absolutely placed so drawing the keys later moves nothing. share-view.js loads keycast-share.js when it is
 * there, which fills it from media/keys.json.
 */
export function keycastBox(d: ViewData, mediaBase: string): string {
  if (!d.keycast) return ''
  return `<div class="kc-layer" data-keycast data-kc-active="0" data-kc-position="${esc(d.keycast.position)}" data-sv-kc-src="${esc(mediaBase)}" aria-hidden="true" hidden><span class="kc-cap" data-kc-cap></span></div>
`
}

/** The page of a recording someone may watch (or the skeleton of an encrypted export). */
export function viewerBody(d: ViewData, o: PageOptions): string {
  const blank = o.encrypted === true
  const t = (value: string): string => (blank ? '' : esc(value))
  const day = (iso: string): string => new Date(iso).toLocaleDateString('en', { year: 'numeric', month: 'short', day: 'numeric' })
  const meta = blank ? '' : esc([day(d.createdAt), d.updatedAt ? `Updated on ${day(d.updatedAt)}` : '', clock(d.durationMs), d.views === null ? '' : `${d.views} ${d.views === 1 ? 'view' : 'views'}`].filter(Boolean).join(' . '))
  const speeds = [0.5, 0.8, 1, 1.2, 1.5, 1.7, 2, 2.5]
  const chapters = blank ? '' : d.chapters.map((c, i) =>
    `<li><button type="button" class="sv-row" data-sv-seek="${c.startMs}" data-sv-chapter="${i}"><span class="sv-time">${clock(c.startMs)}</span><span class="sv-row-text">${esc(c.title)}</span></button></li>`).join('')
  const transcript = blank ? '' : d.transcript.map((c) =>
    `<li><button type="button" class="sv-row" data-sv-seek="${c.startMs}" data-sv-cue><span class="sv-time">${clock(c.startMs)}</span><span class="sv-row-text">${esc(c.text)}</span></button></li>`).join('')
  // Every CTA is drawn; the ones not on screen at the start carry data-sv-cta-off (hidden but keeping their place, so
  // the playhead showing one moves nothing).
  const ctas = blank ? '' : d.ctas.map((c, i) => `<a class="sv-cta" data-sv-cta="${i}"${ctaAttrs(c)}${ctaVisible(c, 0, d.durationMs) ? '' : ' data-sv-cta-off'} href="${esc(c.url)}" target="_blank" rel="noopener noreferrer">${esc(c.label)}</a>`).join('')
  const hideBrand = d.brand.hideBranding
  const logo = d.brand.logo && o.logo ? `<img class="sv-logo" data-sv-logo src="${esc(o.logo)}" width="28" height="28" alt="">` : ''
  const mediaBase = o.media
  const video = o.videoFile ?? 'video'
  return `<main class="sv${o.mode === 'embed' ? ' is-embed' : ''}" data-share-view data-mode="${o.mode}" data-share-id="${esc(d.shareId)}"${styleFor(d.brand.accent)}${blank ? ' data-locked="encrypted" hidden' : ''}>
${o.hideTitle ? '' : `<header class="sv-head" data-sv-head>
<div class="sv-brand">${logo}<span class="sv-brand-name" data-sv-brand-name>${t(d.brand.name)}</span></div>
<div class="sv-titles"><h1 class="sv-title" data-sv-title>${t(d.title)}</h1><p class="sv-meta" data-sv-meta>${meta}</p></div>
<div class="sv-head-actions">
<button type="button" class="sv-btn" data-sv-later aria-pressed="false">${svg('later', 14)}<span data-sv-later-label>Watch later</span></button>
<a class="sv-btn" data-sv-download href="${esc(o.downloadHref ?? `${mediaBase}download`)}" download${d.download ? '' : ' hidden'}>${svg('download', 14)}<span>Download</span></a>
</div>
</header>`}
${d.message || blank ? `<p class="sv-message" data-sv-message${d.message ? '' : ' hidden'}>${t(d.message)}</p>` : ''}
<div class="sv-grid" data-sv-grid>
<div class="sv-main">
<div class="sv-stage" data-sv-stage>
<video class="sv-video" data-sv-video playsinline preload="metadata"${blank ? '' : ` src="${esc(mediaBase)}${video}"`}${d.hasPoster && !blank ? ` poster="${esc(mediaBase)}${o.posterFile ?? 'poster'}"` : ''}>${d.hasCaptions && !blank ? `<track kind="captions" label="Captions" srclang="en" src="${esc(mediaBase)}captions.vtt" data-sv-track>` : ''}</video>
${avatarBox(d, mediaBase)}${keycastBox(d, mediaBase)}<div class="sv-cue" data-sv-cue-box aria-hidden="true"></div>
${d.qualities.length > 0 && !blank ? '<canvas class="sv-hold" data-sv-hold aria-hidden="true" hidden></canvas>\n' : ''}<button type="button" class="sv-bigplay" data-sv-bigplay aria-label="Play">${svg('play', 28)}</button>
</div>
<div class="sv-bar" data-sv-bar role="group" aria-label="Player controls">
<button type="button" class="sv-ctl" data-sv-play aria-label="Play (K)">${svg('play')}</button>
<span class="sv-clock" data-sv-clock>0:00 / ${blank ? '0:00' : clock(d.durationMs)}</span>
<input class="sv-seek" data-sv-progress type="range" min="0" max="1000" value="0" step="1" aria-label="Seek">
<button type="button" class="sv-ctl" data-sv-mute aria-label="Mute (M)" aria-pressed="false">${svg('volume')}</button>
${o.hideSpeed ? '' : `<select class="sv-select" data-sv-speed aria-label="Playback speed">${speeds.map((s) => `<option value="${s}"${s === d.speed ? ' selected' : ''}>${s}x</option>`).join('')}</select>`}<button type="button" class="sv-ctl" data-sv-cc aria-label="Captions (C)" aria-pressed="true"${d.hasCaptions || blank ? '' : ' hidden'}>${svg('cc')}</button>
<button type="button" class="sv-ctl" data-sv-theatre aria-label="Theatre mode (T)" aria-pressed="false">${svg('theatre')}</button>
<button type="button" class="sv-ctl" data-sv-pip aria-label="Picture in picture (P)">${svg('pip')}</button>
${d.qualities.length > 0 && !blank ? `<select class="sv-select sv-quality" data-sv-quality aria-label="Quality"><option value="auto" selected>Auto</option>${d.qualities.map((q) => `<option value="${q.height}">${q.height}p</option>`).join('')}</select>` : ''}<button type="button" class="sv-ctl" data-sv-full aria-label="Fullscreen (F)">${svg('full')}</button>
</div>
<p class="sv-summary" data-sv-summary${d.summary || blank ? '' : ' hidden'}>${t(d.summary)}</p>
<div class="sv-ctas" data-sv-ctas${d.ctas.length || blank ? '' : ' hidden'}>${ctas}</div>
${o.engage && o.signInToComment ? `<p class="sv-signin-note" data-sv-signin-note><a href="${esc(o.signInToComment)}">Sign in</a> to comment or react.</p>` : ''}${o.engage && o.signedAs ? `<p class="sv-signin-note" data-sv-signin-note>Signed in as ${esc(o.signedAs)}. <button type="button" class="sv-link" data-sv-signout>Sign out</button></p>` : ''}
${o.engage ? '<div class="sv-mount" data-sv-reactions></div><div class="sv-mount sv-mount-tall" data-sv-comments></div>' : ''}
</div>
<aside class="sv-side" data-sv-side>
<div class="sv-tabs" role="tablist" data-sv-tabs>
<button type="button" role="tab" class="sv-tab" data-sv-tab="chapters" aria-selected="true">Chapters</button>
<button type="button" role="tab" class="sv-tab" data-sv-tab="transcript" aria-selected="false">Transcript</button>
</div>
<ol class="sv-list" data-sv-page="chapters">${chapters}</ol>
<ol class="sv-list" data-sv-page="transcript" hidden>${transcript}</ol>
<p class="sv-empty" data-sv-empty="chapters"${d.chapters.length === 0 && !blank ? '' : ' hidden'}>No chapters.</p>
</aside>
</div>
<footer class="sv-foot" data-sv-made${hideBrand ? ' hidden' : ''}>Made with FormRec, a local, open recorder</footer>
<script type="application/json" data-sv-boot>${jsonScript(o.boot)}</script>
</main>`
}

/**
 * The video request page (engage's R3-63, /r/<secret> on the share listener): what was asked, then a recorder (camera
 * or screen, with the microphone) or a WebM file to send. Everything is drawn here; share-view.ts wires it.
 */
export function requestBody(info: { title: string; message: string; toName: string; status?: string }, secret: string): string {
  const head = `<header class="sv-head"><div class="sv-titles"><h1 class="sv-title" data-sv-req-title>${esc(info.title)}</h1><p class="sv-meta">${info.toName ? `A video request for ${esc(info.toName)}` : 'A video request'}</p></div></header>
${info.message ? `<p class="sv-message" data-sv-req-message>${esc(info.message)}</p>` : ''}`
  if (info.status && info.status !== 'open') {
    return `<main class="sv sv-request" data-sv-request="${esc(info.status)}" data-mode="request">
${head}
<p class="sv-gate-note" data-sv-note role="status">This request has been answered. Thank you.</p>
</main>`
  }
  return `<main class="sv sv-request" data-sv-request data-mode="request">
${head}
<div class="sv-stage" data-sv-stage><video class="sv-video" data-sv-req-preview playsinline muted></video></div>
<form class="sv-form" data-sv-form="request">
<label class="sv-label">Your name<input class="sv-input" data-sv-input="name" maxlength="80" autocomplete="name"></label>
<label class="sv-label">A note<input class="sv-input" data-sv-input="note" maxlength="2000"></label>
<div class="sv-head-actions">
<button type="button" class="sv-btn is-primary" data-sv-req-record="camera">Record camera</button>
<button type="button" class="sv-btn" data-sv-req-record="screen">Record screen</button>
<button type="button" class="sv-btn" data-sv-req-stop disabled>Stop and send</button>
<label class="sv-btn">Send a WebM file<input class="sv-input" data-sv-req-file type="file" accept="video/webm" hidden></label>
</div>
</form>
<p class="sv-gate-note" data-sv-note role="status"></p>
<script type="application/json" data-sv-boot>${jsonScript({ mode: 'request', api: `/r/${secret}` })}</script>
</main>`
}

/** A gate: the page someone sees before they may watch. Nothing about the recording is shown but what previews may. */
export function gateBody(gate: Gate, o: { shareId: string; mode: Mode; title?: string; ask?: boolean; message?: string; boot?: Record<string, unknown>; signin?: SignInOptions; as?: string }): string {
  const heading = o.title ? esc(o.title) : 'A FormRec recording'
  const methods = o.signin && (o.signin.email || o.signin.providers.length > 0) ? signInForms(o.signin) : ''
  const unset = '<p class="sv-gate-text">Signing in is not set up on this server yet. The person who shared this can set it up in FormRec, Settings, Viewer sign-in.</p>'
  const forms: Record<Gate, string> = {
    workspace: `<p class="sv-gate-text">This recording is open to people in a workspace. Sign in with your work email to watch.</p>${methods || unset}`,
    denied: `<p class="sv-gate-text">You are signed in as ${esc(o.as ?? 'someone')}, and this account may not watch this recording. Sign in with another account or ask the person who shared it.</p>
<div class="sv-form"><button class="sv-btn is-primary" type="button" data-sv-signout>Sign out</button></div>`,
    password: `<p class="sv-gate-text">This recording is protected with a password.</p>
<form class="sv-form" data-sv-form="password"><label class="sv-label">Password<input class="sv-input" data-sv-input="password" type="password" autocomplete="current-password" required maxlength="200"></label><button class="sv-btn is-primary" type="submit">Watch</button></form>`,
    people: methods ? `<p class="sv-gate-text">This recording is shared with specific people. Sign in with your email to watch.</p>${methods}` : `<p class="sv-gate-text">This recording is shared with specific people. Enter your email; the person who shared it gives you a one-time code.</p>
<form class="sv-form" data-sv-form="people-start"><label class="sv-label">Email<input class="sv-input" data-sv-input="email" type="email" autocomplete="email" required maxlength="254"></label><button class="sv-btn is-primary" type="submit">Get a code</button></form>
<form class="sv-form" data-sv-form="people-finish"><label class="sv-label">Code<input class="sv-input" data-sv-input="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}"></label><button class="sv-btn" type="submit">Verify</button></form>`,
    email: `<p class="sv-gate-text">${o.ask ? 'The person who shared this would like to know who is watching.' : 'Enter your email to watch this recording.'}</p>
<form class="sv-form" data-sv-form="email"><label class="sv-label">Email<input class="sv-input" data-sv-input="email" type="email" autocomplete="email" required maxlength="254"></label><button class="sv-btn is-primary" type="submit">Watch</button>${o.ask ? '<button class="sv-btn" type="button" data-sv-skip>Skip</button>' : ''}</form>`,
    expired: '<p class="sv-gate-text">This link has expired or was stopped. Ask the person who shared it for a new one.</p>',
    encrypted: `<p class="sv-gate-text">This page is encrypted. Enter the password you were given.</p>
<form class="sv-form" data-sv-form="decrypt"><label class="sv-label">Password<input class="sv-input" data-sv-input="password" type="password" autocomplete="current-password" required maxlength="200"></label><button class="sv-btn is-primary" type="submit">Open</button></form>`,
  }
  return `<div class="sv-gate" data-sv-gate="${gate}" data-share-id="${esc(o.shareId)}" data-mode="${o.mode}">
<div class="sv-gate-card">
<span class="sv-gate-icon">${svg('lock', 22)}</span>
<h1 class="sv-gate-title">${heading}</h1>
${o.message ? `<p class="sv-message">${esc(o.message)}</p>` : ''}
${forms[gate]}
<p class="sv-gate-note" data-sv-note role="status"></p>
</div>
${o.boot ? `<script type="application/json" data-sv-boot>${jsonScript(o.boot)}</script>` : ''}
</div>`
}

/** A sign-in that did not work (an used link, a refused provider): a card with the reason and the way back. */
export function noticeBody(title: string, text: string): string {
  return `<div class="sv-gate" data-sv-gate="notice">
<div class="sv-gate-card">
<span class="sv-gate-icon">${svg('lock', 22)}</span>
<h1 class="sv-gate-title">${esc(title)}</h1>
<p class="sv-gate-text" data-sv-notice>${esc(text)}</p>
<div class="sv-form"><a class="sv-btn is-primary" href="/">Back</a></div>
</div>
</div>`
}

export interface FrontRow { title: string; shareId: string; group: 'listed' | 'mine' }

/**
 * A server's front page (R3-05, R3-06): "Shared with me" for a signed-in viewer (the shares open to them here, with
 * Sign out), or the sign-in controls for a viewer who is not; the shares listed for everyone; watch later. Every
 * block is drawn in the first frame, so signing in or out replaces the page and nothing moves while it loads.
 */
export function frontBody(o: { rows: FrontRow[]; as?: string; name?: string; signin: SignInOptions; publicServer?: boolean }): string {
  const list = (group: FrontRow['group']): string => o.rows.filter((r) => r.group === group).map((r) => `<li><a class="sv-row" href="/v/${r.shareId}" data-sv-listed="${r.shareId}"><span class="sv-row-text">${esc(r.title)}</span></a></li>`).join('')
  const methods = o.signin.email || o.signin.providers.length > 0
  const mine = o.as
    ? `<div class="sv-account" data-sv-account="in"><p class="sv-meta">Signed in as <strong data-sv-as>${esc(o.name ? `${o.name} (${o.as})` : o.as)}</strong></p><button type="button" class="sv-btn" data-sv-signout>Sign out</button></div>`
    : `<div class="sv-account" data-sv-account="out">${methods ? `<p class="sv-meta">Sign in to see the recordings shared with you here.</p>${signInForms(o.signin)}<p class="sv-gate-note" data-sv-note role="status"></p>` : '<p class="sv-meta">Open a link shared with your email and verify it once to see them all here.</p>'}</div>`
  // A server open to the internet (the tunnel, the relay) lists nothing for everyone: only the shares the signed-in
  // viewer may open, and the sign-in controls. The shares listed for everyone are the local network's alone.
  const everyone = o.publicServer ? '' : `\n<section class="sv-section"><h2 class="sv-h2">Shared with everyone here</h2><ol class="sv-list sv-box" data-sv-index="listed">${list('listed')}</ol></section>`
  return `<main class="sv sv-index" data-share-view data-mode="index"${o.publicServer ? ' data-sv-public' : ''}>
<header class="sv-head"><div class="sv-titles"><h1 class="sv-title">${o.publicServer ? 'FormRec' : 'Recordings on this network'}</h1><p class="sv-meta">${o.publicServer ? 'Recordings are shared here by link, or with the people they are shared with.' : 'Shared from FormRec.'}</p></div></header>
<section class="sv-section" data-sv-gate-zone><h2 class="sv-h2">Shared with me</h2>${mine}<ol class="sv-list sv-box" data-sv-index="mine">${list('mine')}</ol></section>${everyone}
<section class="sv-section"><h2 class="sv-h2">Watch later</h2><ol class="sv-list sv-box" data-sv-later-list></ol></section>
<script type="application/json" data-sv-boot>{"mode":"index"}</script>
</main>`
}

export { clock, timeParam }

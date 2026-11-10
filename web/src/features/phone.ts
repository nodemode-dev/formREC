/**
 * The phone feature's client side: the "Record from your phone" card, on Home and as Settings > Phone. It shows a QR
 * code (drawn here as SVG from ../phone-qr.ts) for the phone page on the guest listener (https://<this computer>:8771
 * /phone/), the link as text, and a one-time pairing code; a fresh code rides in the QR link's fragment (#pair=...),
 * which the phone's browser never sends to the network. The card's every part exists when it is built; the status is
 * filled in place.
 */
import { h } from '../dom.js'
import { api } from '../api.js'
import { encodeQr, phoneQrPath } from '../phone-qr.js'
import { settingsSections } from './registry.js'

interface PhoneStatus { enabled: boolean; links: string[]; codeLive: boolean; devices: number; fingerprint?: string }

const SVG = 'http://www.w3.org/2000/svg'
function svg(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  return el
}
function phoneIcon(size = 16): SVGSVGElement {
  const icon = svg('svg', { viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'rv-icon' }) as SVGSVGElement
  icon.append(svg('path', { d: 'M8 3h8a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM11 18h2' }))
  return icon
}
function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text
}

/** The link the QR code carries: the phone page, with a live code in the fragment. */
export function qrLink(link: string, code?: string): string {
  return code ? `${link}#pair=${code}` : link
}

/** "123 456" */
export function spacedCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code
}

/** The card; `where` names its place for tests and styles. */
export function phoneCard(where: 'home' | 'settings'): HTMLElement {
  const path = svg('path', { d: '', class: 'phone-qr-ink' })
  const qr = svg('svg', { viewBox: '0 0 33 33', class: 'phone-qr-svg', role: 'img', 'aria-label': 'QR code for the phone link', 'shape-rendering': 'crispEdges' })
  qr.append(svg('rect', { x: '0', y: '0', width: '100%', height: '100%', class: 'phone-qr-paper' }), path)
  const qrBox = h('div', { class: 'phone-qr', 'data-phone-qr': '', 'data-ready': 'false' }, qr, h('span', { class: 'phone-qr-off' }, phoneIcon(28)))
  const link = h('code', { class: 'phone-link', 'data-phone-link': '' }, 'Checking the network listener')
  const codeValue = h('strong', { class: 'phone-code', 'data-phone-code-value': '' }, '--- ---')
  const codeNote = h('span', { class: 'phone-code-note', 'data-phone-code-note': '' }, 'No code yet')
  const toggle = h('button', { type: 'button', class: 'btn phone-btn', 'data-phone-toggle': '' }, 'Turn on') as HTMLButtonElement
  const newCode = h('button', { type: 'button', class: 'btn phone-btn', 'data-phone-new-code': '', disabled: true }, 'Show a pairing code') as HTMLButtonElement
  const copy = h('button', { type: 'button', class: 'btn btn-ghost phone-btn', 'data-phone-copy': '', disabled: true }, 'Copy link') as HTMLButtonElement
  const note = h('p', { class: 'phone-note', 'data-phone-note': '' }, 'Camera (front or back), audio only, or the screen where the phone allows it (Android Chrome; not iPhone Safari). No app to install; Add to Home Screen keeps it one tap away.')
  const card = h('section', { class: 'phone-card', 'data-phone-card': where, 'data-state': 'unknown' },
    qrBox,
    h('div', { class: 'phone-card-text' },
      h(where === 'home' ? 'h2' : 'h4', { class: 'phone-title' }, phoneIcon(), h('span', {}, 'Record from your phone')),
      h('p', { class: 'phone-sub' }, 'Scan with the phone\'s camera on this network, accept the certificate once, enter the code, record. It lands in this library.'),
      link,
      h('div', { class: 'phone-code-row' }, codeValue, codeNote),
      h('div', { class: 'phone-actions' }, toggle, newCode, copy),
      note,
    ),
  )

  let status: PhoneStatus | undefined
  let code: { code: string; expiresAt: number } | undefined
  let timer: number | undefined

  const draw = (): void => {
    if (timer !== undefined && !card.isConnected && card.dataset['phoneCard'] === 'home') {
      window.clearInterval(timer)
      timer = undefined
      return
    }
    const target = status?.links[0]
    card.dataset['state'] = status ? (status.enabled ? 'on' : 'off') : 'error'
    qrBox.dataset['ready'] = String(Boolean(target))
    if (!target) {
      path.setAttribute('d', '')
      setText(link, status ? 'Off: turn on to show the link and QR code' : 'FormRec could not read the network listener')
    } else {
      const live = code && code.expiresAt > Date.now() ? code.code : undefined
      const matrix = encodeQr(qrLink(target, live))
      qr.setAttribute('viewBox', `0 0 ${matrix.size + 8} ${matrix.size + 8}`)
      path.setAttribute('d', phoneQrPath(matrix))
      qrBox.dataset['qrVersion'] = String(matrix.version)
      setText(link, target)
      link.dataset['href'] = qrLink(target, live)
    }
    setText(toggle, status?.enabled ? 'Turn off' : 'Turn on')
    toggle.dataset['on'] = String(Boolean(status?.enabled))
    newCode.disabled = !status?.enabled
    copy.disabled = !target
    const left = code ? code.expiresAt - Date.now() : 0
    if (code && left > 0) {
      setText(codeValue, spacedCode(code.code))
      const s = Math.ceil(left / 1000)
      setText(codeNote, `Works once, for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`)
    } else {
      if (code) {
        code = undefined
        window.clearInterval(timer)
        timer = undefined
        draw()
        return
      }
      setText(codeValue, '--- ---')
      setText(codeNote, status?.codeLive ? 'A code is live (shown where it was made)' : 'No code yet')
    }
  }

  const refresh = async (): Promise<void> => {
    try {
      status = await api.json<PhoneStatus>('/api/phone', 'GET')
    } catch {
      status = undefined
    }
    draw()
  }

  toggle.addEventListener('click', async () => {
    toggle.disabled = true
    try {
      await api.setGuests(!status?.enabled)
      if (status?.enabled) code = undefined
    } catch (error) {
      setText(note, (error as Error).message)
    }
    toggle.disabled = false
    await refresh()
  })
  newCode.addEventListener('click', async () => {
    newCode.disabled = true
    try {
      code = await api.newCode()
      window.clearInterval(timer)
      timer = window.setInterval(draw, 1000)
    } catch (error) {
      setText(note, (error as Error).message)
    }
    await refresh()
  })
  copy.addEventListener('click', () => {
    const text = link.dataset['href']
    if (text) void navigator.clipboard?.writeText(text).then(() => setText(copy, 'Copied'), () => undefined)
  })
  // Refresh whenever the card comes into view (Settings builds it once; Home each visit).
  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) void refresh() }).observe(card)
  } else void refresh()
  return card
}

settingsSections.add({
  id: 'phone',
  title: 'Phone',
  order: 60,
  icon: () => phoneIcon(),
  render: () => phoneCard('settings'),
})

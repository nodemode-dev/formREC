/*
 * On Gmail, GitHub, GitLab, Jira, Linear, HubSpot and Zendesk:
 * - a FormRec record button beside each compose box (Quick Record from where you write); when the take is saved, its
 *   link is inserted into that box;
 * - FormRec links in what you read are followed by an inline player card.
 *
 * Nothing here moves the page's own layout while you work: the record button is a fixed-position overlay anchored to
 * the compose box's corner (it takes no space), and a player card is a block of fixed 16:9 size inserted once, after
 * the link, outside anything editable. Everything is built with createElement and textContent, never parsed HTML.
 * Every element is found by data attributes.
 */
;(function () {
  'use strict'
  var L = globalThis.FormRecLinks
  if (!L || window.__formrecSites) return
  window.__formrecSites = true
  var site = L.siteOf(location.hostname)
  if (!site) return

  var selectors = L.composeSelectors(site).join(',')
  var buttons = new Map()
  var lastCompose = null
  var shareOrigins = []

  var ICON_NS = 'http://www.w3.org/2000/svg'
  function recordIcon() {
    var svg = document.createElementNS(ICON_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', '16')
    svg.setAttribute('height', '16')
    svg.setAttribute('aria-hidden', 'true')
    var ring = document.createElementNS(ICON_NS, 'circle')
    ring.setAttribute('cx', '12'); ring.setAttribute('cy', '12'); ring.setAttribute('r', '8')
    ring.setAttribute('fill', 'none'); ring.setAttribute('stroke', 'currentColor'); ring.setAttribute('stroke-width', '1.8')
    var dot = document.createElementNS(ICON_NS, 'circle')
    dot.setAttribute('cx', '12'); dot.setAttribute('cy', '12'); dot.setAttribute('r', '4'); dot.setAttribute('fill', 'currentColor')
    svg.append(ring, dot)
    return svg
  }

  var STYLE =
    ':host{all:initial;--fr-bg:#e5484d;--fr-fg:#fff;--fr-size:28px;--fr-radius:14px;--fr-shadow:0 2px 8px rgba(0,0,0,.25);--fr-focus:#7aa7ff}' +
    'button{all:unset;box-sizing:border-box;display:grid;place-items:center;width:var(--fr-size);height:var(--fr-size);border-radius:var(--fr-radius);' +
    'background:var(--fr-bg);color:var(--fr-fg);box-shadow:var(--fr-shadow);cursor:pointer}' +
    'button:focus-visible{outline:2px solid var(--fr-focus);outline-offset:2px}'

  function makeButton(box) {
    var host = document.createElement('formrec-record')
    host.setAttribute('data-formrec-record', site)
    host.style.cssText = 'position:fixed;z-index:2147483645;width:28px;height:28px;display:block;contain:strict;'
    var root = host.attachShadow({ mode: 'closed' })
    var style = document.createElement('style')
    style.textContent = STYLE
    var button = document.createElement('button')
    button.setAttribute('type', 'button')
    button.setAttribute('aria-label', 'Record with FormRec and insert the link')
    button.setAttribute('title', 'Record with FormRec')
    button.setAttribute('data-formrec-record-button', '')
    button.append(recordIcon())
    button.addEventListener('click', function (e) {
      e.preventDefault()
      e.stopPropagation()
      lastCompose = box
      chrome.runtime.sendMessage({ type: 'compose-record', title: document.title.slice(0, 120) })
    })
    root.append(style, button)
    document.documentElement.append(host)
    return host
  }

  function position(box, host) {
    var r = box.getBoundingClientRect()
    var visible = r.width > 80 && r.height > 20 && r.bottom > 0 && r.top < innerHeight
    host.style.visibility = visible ? 'visible' : 'hidden'
    if (!visible) return
    host.style.left = Math.round(r.right - 36) + 'px'
    host.style.top = Math.round(r.bottom - 36) + 'px'
  }

  function scanCompose() {
    var boxes = selectors ? document.querySelectorAll(selectors) : []
    var live = new Set()
    for (var i = 0; i < boxes.length; i += 1) {
      var box = boxes[i]
      live.add(box)
      if (!buttons.has(box)) buttons.set(box, makeButton(box))
      position(box, buttons.get(box))
    }
    buttons.forEach(function (host, box) {
      if (!live.has(box) || !box.isConnected) {
        host.remove()
        buttons.delete(box)
      }
    })
  }

  function insertLink(url, title) {
    var box = lastCompose && lastCompose.isConnected ? lastCompose : document.querySelector(selectors)
    var text = L.insertionFor(site, title, url)
    if (!box || !text) return false
    box.focus()
    if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') {
      var start = box.selectionStart != null ? box.selectionStart : box.value.length
      var end = box.selectionEnd != null ? box.selectionEnd : start
      var before = box.value.slice(0, start)
      var spacer = before && !/\s$/.test(before) ? ' ' : ''
      box.setRangeText(spacer + text, start, end, 'end')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    } else {
      // Rich editors (Gmail, Jira, Linear, HubSpot, Zendesk) take typed text through their own input handling.
      if (!document.execCommand('insertText', false, text)) box.append(document.createTextNode(text))
    }
    return true
  }

  function editable(node) {
    for (var el = node; el && el !== document.body; el = el.parentElement) {
      if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return true
    }
    return false
  }

  function card(link) {
    var params = link.kind === 'local' ? 'kind=local&id=' + encodeURIComponent(link.id) + '&port=' + link.port : 'kind=share&url=' + encodeURIComponent(link.url)
    var wrap = document.createElement('formrec-card')
    wrap.setAttribute('data-formrec-card', link.kind)
    wrap.style.cssText = 'display:block;width:min(100%,480px);aspect-ratio:480/302;margin:8px 0;contain:strict;'
    var root = wrap.attachShadow({ mode: 'closed' })
    var style = document.createElement('style')
    style.textContent = ':host{--fr-radius:10px;--fr-line:rgba(127,127,127,.35)}iframe{display:block;width:100%;height:100%;border:1px solid var(--fr-line);border-radius:var(--fr-radius);box-sizing:border-box}'
    var frame = document.createElement('iframe')
    frame.setAttribute('title', 'FormRec recording')
    frame.setAttribute('allow', 'fullscreen')
    frame.setAttribute('loading', 'lazy')
    frame.src = chrome.runtime.getURL('player.html') + '?' + params
    root.append(style, frame)
    return wrap
  }

  function scanLinks() {
    var anchors = document.querySelectorAll('a[href]:not([data-formrec-unfurled])')
    for (var i = 0; i < anchors.length; i += 1) {
      var a = anchors[i]
      a.setAttribute('data-formrec-unfurled', '')
      if (editable(a)) continue
      var link = L.formrecLink(a.href, shareOrigins)
      if (!link) continue
      a.after(card(link))
    }
  }

  var queued = false
  function schedule() {
    if (queued) return
    queued = true
    requestAnimationFrame(function () {
      queued = false
      scanCompose()
      scanLinks()
    })
  }

  chrome.runtime.onMessage.addListener(function (message) {
    if (message && message.type === 'formrec-insert' && typeof message.url === 'string') insertLink(message.url, message.title)
  })
  chrome.runtime.sendMessage({ type: 'share-origins' }, function (reply) {
    if (reply && Array.isArray(reply.origins)) shareOrigins = reply.origins
    schedule()
  })
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true })
  addEventListener('scroll', function () { buttons.forEach(function (host, box) { position(box, host) }) }, { passive: true, capture: true })
  addEventListener('resize', schedule, { passive: true })
  // Exposed for the extension's own tests (a page cannot reach it: content scripts run in their own world).
  window.__formrecInsertLink = insertLink
})()

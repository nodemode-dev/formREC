/*
 * FormRec for Zendesk: the ticket sidebar app (Zendesk Apps Framework v2).
 *
 * - Recent recordings: client.request to the relay's /apps/zendesk/recent. The shared secret travels as the secure
 *   setting placeholder {{setting.sharedSecret}} with secure: true, so Zendesk's proxy adds it and it never reaches
 *   this browser.
 * - Insert: the relay builds the comment HTML (the GIF thumbnail linked to the share, or just the link when the
 *   share hides previews) and ticket.comment is appended with client.invoke('comment.appendHtml', html).
 * - Record: FormRec's deep link formrec://record opens the recorder on the agent's computer.
 * - In this ticket: links to this relay's /v/ or /e/ pages found in the ticket's comments are resolved by the relay
 *   and played inline in an iframe of the share's /e/ player.
 *
 * Text is set with textContent and attributes; nothing from the relay or the ticket is parsed as HTML here.
 * The helpers at the top are pure so tests can run them.
 */
(function () {
  'use strict'

  var SECRET_HEADER = 'X-FormRec-Secret'
  var SECRET_PLACEHOLDER = '{{setting.sharedSecret}}'
  var SHARE_PATH = /^\/(?:v|e)\/[A-Za-z0-9_-]{1,128}\/?$/

  /** https://<host> for the relay host setting, or '' when the setting is not a plain host name. */
  function relayBase(host) {
    var h = String(host || '').trim().replace(/\/+$/, '')
    return /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(h) ? 'https://' + h : ''
  }

  /** The options for client.request: the secret as a placeholder in a header, secure so the proxy fills it in. */
  function requestOptions(base, route, body) {
    var opts = {
      url: base + '/apps/zendesk/' + route,
      type: body === undefined ? 'GET' : 'POST',
      headers: {},
      accepts: 'application/json',
      dataType: 'json',
      secure: true
    }
    opts.headers[SECRET_HEADER] = SECRET_PLACEHOLDER
    if (body !== undefined) {
      opts.contentType = 'application/json'
      opts.data = JSON.stringify(body)
    }
    return opts
  }

  function decodeAttr(value) {
    return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  }

  /** The distinct links in comment HTML that point at this relay's share pages (/v/<id> or /e/<id>). */
  function shareLinks(base, htmlValues) {
    var found = []
    if (!base) return found
    for (var i = 0; i < htmlValues.length; i++) {
      var re = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
      var m
      while ((m = re.exec(String(htmlValues[i] || ''))) !== null) {
        var href = decodeAttr(m[1] !== undefined ? m[1] : m[2])
        var u
        try { u = new URL(href) } catch (e) { continue }
        if (u.origin === base && SHARE_PATH.test(u.pathname) && found.indexOf(u.href) < 0) found.push(u.href)
      }
    }
    return found.slice(0, 20)
  }

  /** Whether an address is an https page on the relay, so an iframe never points anywhere else. */
  function onRelay(base, address) {
    try { return !!base && new URL(address).origin === base } catch (e) { return false }
  }

  function clock(ms) {
    var total = Math.max(0, Math.round(ms / 1000))
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0')
  }

  var api = { relayBase: relayBase, requestOptions: requestOptions, shareLinks: shareLinks, onRelay: onRelay, clock: clock }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  if (typeof document === 'undefined' || typeof ZAFClient === 'undefined') return

  var client = ZAFClient.init()
  var root = document.querySelector('[data-fr="app"]')
  var statusEl = root.querySelector('[data-fr="status"]')
  var recentEl = root.querySelector('[data-fr="recent"]')
  var ticketEl = root.querySelector('[data-fr="ticket"]')
  var linkedEl = root.querySelector('[data-fr="linked"]')
  var base = ''

  /** The sidebar's English text (the framework v2 iframe has no translation lookup; translations/en.json holds the app's listing text). */
  function t(key, fallback) { return fallback }

  function say(message) { statusEl.textContent = message }

  function fit() { client.invoke('resize', { width: '100%', height: document.documentElement.scrollHeight + 'px' }) }

  function el(tag, attrs, text) {
    var node = document.createElement(tag)
    Object.keys(attrs || {}).forEach(function (k) { node.setAttribute(k, attrs[k]) })
    if (text !== undefined) node.textContent = text
    return node
  }

  function button(role, label, onClick) {
    var b = el('button', { type: 'button', 'data-fr': role }, label)
    b.addEventListener('click', onClick)
    return b
  }

  function picture(rec) {
    var shown = rec.gifUrl || rec.posterUrl
    if (rec.preview && shown && shown.indexOf('https://') === 0) return el('img', { src: shown, alt: '', width: '80', height: '45', loading: 'lazy' })
    return el('span', { 'data-fr': 'blank' })
  }

  function row(rec, withInsert) {
    var li = el('li', { 'data-fr': 'rec', 'data-share': rec.shareId })
    li.appendChild(picture(rec))
    var body = el('div')
    body.appendChild(el('div', { 'data-fr': 'name' }, rec.preview ? rec.title || t('untitled', 'Recording') : t('linkOnly', 'Recording (link only)')))
    if (rec.preview && rec.durationMs > 0) body.appendChild(el('div', { 'data-fr': 'meta' }, clock(rec.durationMs)))
    var actions = el('div', { 'data-fr': 'actions' })
    if (withInsert) actions.appendChild(button('insert', t('insert', 'Insert'), function () { insert(rec) }))
    if (onRelay(base, rec.embedUrl)) actions.appendChild(button('play', t('play', 'Play'), function () { togglePlayer(li, rec) }))
    body.appendChild(actions)
    li.appendChild(body)
    return li
  }

  function togglePlayer(li, rec) {
    var existing = li.querySelector('[data-fr="player"]')
    if (existing) { existing.remove(); fit(); return }
    var frame = el('iframe', { 'data-fr': 'player', src: rec.embedUrl, allow: 'fullscreen', title: rec.title || 'FormRec' })
    li.appendChild(frame)
    fit()
  }

  function insert(rec) {
    client.request(requestOptions(base, 'insert', { shareId: rec.shareId })).then(function (reply) {
      return client.invoke('comment.appendHtml', reply.html)
    }).then(function () { say(t('inserted', 'Inserted in your reply.')) }, function () { say(t('failed', 'Could not reach FormRec.')) })
  }

  function fill(list, recs, withInsert) {
    var rows = recs.map(function (r) { return row(r, withInsert) })
    list.replaceChildren.apply(list, rows)
  }

  function showRecent() {
    return client.request(requestOptions(base, 'recent?limit=10')).then(function (reply) {
      fill(recentEl, reply.recordings, true)
      if (reply.recordings.length === 0) say(t('empty', 'No shared recordings yet.'))
    })
  }

  function showLinked() {
    return client.get('ticket.comments').then(function (data) {
      var comments = data['ticket.comments'] || []
      var links = shareLinks(base, comments.map(function (c) { return c.value }))
      if (links.length === 0) { ticketEl.hidden = true; return }
      return client.request(requestOptions(base, 'resolve', { links: links })).then(function (reply) {
        ticketEl.hidden = reply.recordings.length === 0
        fill(linkedEl, reply.recordings, false)
      })
    })
  }

  function refresh() {
    say('')
    return Promise.all([showRecent(), showLinked()]).then(fit, function () { say(t('failed', 'Could not reach FormRec.')); fit() })
  }

  client.metadata().then(function (meta) {
    base = relayBase(meta.settings && meta.settings.relayHost)
    if (!base) { say(t('failed', 'Could not reach FormRec.')); return }
    return refresh()
  })
  client.on('app.activated', refresh)
})()

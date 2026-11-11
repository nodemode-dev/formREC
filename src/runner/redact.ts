/**
 * Automatic redaction for walkthroughs: a script injected into every page (and frame) before the page's own scripts,
 * which covers what looks secret with a box drawn over it, so the recording never holds it. It covers
 *   - password fields, fields whose autocomplete is cc-* or one-time-code, and fields marked data-formrec-redact;
 *   - text and field values that look like API keys, tokens, card numbers (Luhn) or email addresses (the finder in
 *     src/features/redact/finder.ts, the same source the server uses);
 *   - what the walkthrough's `redact` targets name (a selector, a test id, a placeholder, a label, a role and name, or
 *     a text).
 * A MutationObserver covers new nodes before the next paint; each pass has a time budget and a cap on covers, and every
 * call into the DOM is wrapped, so the script never throws into the page and never fails a step. The covers live in a
 * closed shadow root with pointer-events off (like the overlay). What was found stays in the page: it is never sent to
 * the runner, a file or a log.
 */
import type { Target, Walkthrough } from '../model/walkthrough.js'
import { FINDER_SOURCE, findSecrets, replacementFor } from '../features/redact/finder.js'

/** The parts of a target the page script can resolve by itself. */
export function pageTargets(targets: readonly Target[] | undefined): Target[] {
  return (targets ?? []).slice(0, 50).map((t) => ({ ...t }))
}

const BODY = String.raw`
(function () {
  if (window.__formrecRedact) return
  var CFG = __CONFIG__
  var MAX_COVERS = 300, BUDGET_MS = 10, SCAN_MAX_CHARS = 6000
  var host, root, layer, ready = false
  var covers = [], coverOf = new WeakMap(), nodeCovers = new WeakMap()
  var queue = [], queued = new WeakSet(), scheduled = false, targetsPending = false
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1, TEMPLATE: 1 }
  // Shadow roots the page makes, open or closed: a closed root cannot be reached through element.shadowRoot, so
  // attachShadow is wrapped to keep each one, and each is watched like the document.
  var shadows = [], shadowOf = new WeakMap(), observer = null
  var OBSERVE = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['type', 'autocomplete', 'data-formrec-redact'] }
  function watch(sr) { if (observer) try { observer.observe(sr, OBSERVE) } catch (e) {} }

  function mount() {
    if (host && host.isConnected) return true
    if (!document.documentElement) return false
    try {
      host = document.createElement('formrec-redact')
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647'
      root = host.attachShadow({ mode: 'closed' })
      layer = document.createElement('div')
      var css = '.k{position:fixed;box-sizing:border-box;overflow:hidden;display:flex;align-items:center;padding:0 8px;letter-spacing:2px;font:700 14px/1 system-ui,sans-serif}'
      var styled = false
      try {
        if (root.adoptedStyleSheets !== undefined && typeof CSSStyleSheet === 'function') {
          var sheet = new CSSStyleSheet(); sheet.replaceSync(css); root.adoptedStyleSheets = [sheet]; styled = true
        }
      } catch (e) {}
      if (!styled) { var s = document.createElement('style'); s.textContent = css; root.appendChild(s) }
      root.appendChild(layer)
      document.documentElement.appendChild(host)
      return true
    } catch (e) { return false }
  }
` + FINDER_SOURCE + String.raw`
  function backdrop(el) {
    try {
      for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
        var c = getComputedStyle(n).backgroundColor
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c
      }
    } catch (e) {}
    return 'Canvas'
  }

  function drawn(c) {
    var rects = []
    try {
      if (c.range) {
        if (!c.node.isConnected) return null
        var r = document.createRange()
        r.setStart(c.node, Math.min(c.start, c.node.length)); r.setEnd(c.node, Math.min(c.end, c.node.length))
        var list = r.getClientRects()
        for (var i = 0; i < list.length; i++) rects.push(list[i])
      } else {
        if (!c.el.isConnected) return null
        var b = c.el.getBoundingClientRect()
        rects.push(b)
      }
    } catch (e) { return null }
    return rects
  }

  function place(c) {
    var rects = drawn(c)
    if (rects === null) return false
    while (c.boxes.length < rects.length && c.boxes.length < 12) {
      var d = document.createElement('div'); d.className = 'k'; layer.appendChild(d); c.boxes.push(d)
      var s = d.style
      if (c.field) { s.background = c.bg; s.color = c.fg; s.borderRadius = '3px' } else s.background = '#2b2f36'
    }
    for (var i = 0; i < c.boxes.length; i++) {
      var box = c.boxes[i], r = rects[i]
      if (!r || r.width <= 0 || r.height <= 0) { box.style.display = 'none'; continue }
      box.style.display = 'flex'
      box.style.left = r.left + 'px'; box.style.top = r.top + 'px'; box.style.width = r.width + 'px'; box.style.height = r.height + 'px'
    }
    if (c.field) {
      var n = Math.min(String(c.el.value || '').length, 64)
      if (c.n !== n && c.boxes[0]) { c.n = n; c.boxes[0].textContent = '\u2022'.repeat(n) }
    }
    return true
  }

  var looping = false
  function loop() {
    for (var i = covers.length - 1; i >= 0; i--) if (!place(covers[i])) drop(i)
    if (covers.length) requestAnimationFrame(loop); else looping = false
  }
  function drop(i) {
    var c = covers[i]
    for (var k = 0; k < c.boxes.length; k++) c.boxes[k].remove()
    covers.splice(i, 1)
  }

  function addCover(c) {
    if (covers.length >= MAX_COVERS || !mount()) return null
    c.boxes = []
    if (c.field) {
      c.bg = backdrop(c.el)
      try { c.fg = getComputedStyle(c.el).color } catch (e) { c.fg = '#14161a' }
    }
    covers.push(c)
    place(c)
    if (!looping) { looping = true; requestAnimationFrame(loop) }
    return c
  }

  function coverElement(el, field) {
    if (!el || coverOf.has(el)) return
    var c = addCover({ el: el, field: field, n: -1 })
    if (c) coverOf.set(el, c)
  }
  function coverRange(node, start, end) {
    var list = nodeCovers.get(node) || []
    for (var i = 0; i < list.length; i++) if (list[i].start === start && list[i].end === end) return
    var c = addCover({ range: true, node: node, start: start, end: end, field: false })
    if (c) { list.push(c); nodeCovers.set(node, list) }
  }
  function uncoverNode(node) {
    var list = nodeCovers.get(node)
    if (!list) return
    nodeCovers.delete(node)
    for (var i = 0; i < list.length; i++) { var at = covers.indexOf(list[i]); if (at >= 0) drop(at) }
  }

  var CC = /(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password)(\s|$)/i
  function isSecretField(el) {
    var type = (el.getAttribute('type') || '').toLowerCase()
    if (type === 'password') return true
    if (el.hasAttribute('data-formrec-redact')) return true
    return CC.test(el.getAttribute('autocomplete') || '')
  }
  function checkField(el) {
    if (coverOf.has(el)) return
    var tag = el.tagName
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return
    if (isSecretField(el)) return coverElement(el, true)
    var type = (el.getAttribute('type') || 'text').toLowerCase()
    if (type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit' || type === 'range' || type === 'color' || type === 'file') return
    var v = String(el.value || '').slice(0, SCAN_MAX_CHARS)
    if (!v) return
    if (formrecStartsSecret(v) || formrecFind(v, { phones: false }).length) coverElement(el, true)
  }

  function scanText(node) {
    uncoverNode(node)
    splitLater(node)
    var text = node.data
    if (!text || text.length < 5) return
    var found = formrecFind(text.length > SCAN_MAX_CHARS ? text.slice(0, SCAN_MAX_CHARS) : text, { phones: false })
    for (var i = 0; i < found.length; i++) coverRange(node, found[i].start, found[i].end)
  }

  // A key or a card number split over adjacent text nodes (<span>sk-live_</span><span>abc...</span>): the text nodes of
  // one line of content (the nearest ancestor that is not inline) are joined and looked at together, and a match that
  // runs over more than one node is covered piece by piece. Done in a microtask, once per container, so it is still
  // before the next paint and a large insertion is not scanned once per node.
  var SPLIT_MAX_CHARS = 4000, SPLIT_MAX_NODES = 300
  var splitCovers = new WeakMap(), splitQueue = [], splitQueued = new WeakSet()
  function blockOf(node) {
    try {
      var el = node.parentElement
      for (var i = 0; el && i < 8; i++, el = el.parentElement) {
        var d = getComputedStyle(el).display
        if (d !== 'inline' && d !== 'contents') return el
      }
      return el
    } catch (e) { return null }
  }
  function splitLater(node) {
    var box = blockOf(node)
    if (!box || splitQueued.has(box) || box === host) return
    splitQueued.add(box); splitQueue.push(box)
    if (splitQueue.length === 1) Promise.resolve().then(splitFlush)
  }
  function splitFlush() {
    var list = splitQueue; splitQueue = []
    for (var i = 0; i < list.length; i++) { splitQueued.delete(list[i]); try { splitScan(list[i]) } catch (e) {} }
  }
  function splitScan(box) {
    var old = splitCovers.get(box)
    if (old) { splitCovers.delete(box); for (var o = 0; o < old.length; o++) { var at = covers.indexOf(old[o]); if (at >= 0) drop(at) } }
    if (!box.isConnected) return
    var walker = document.createTreeWalker(box, 4), node, nodes = [], starts = [], joined = ''
    while ((node = walker.nextNode())) {
      if (nodes.length >= SPLIT_MAX_NODES || joined.length >= SPLIT_MAX_CHARS) break
      if (skipped(node) || blockOf(node) !== box) continue
      nodes.push(node); starts.push(joined.length); joined += node.data
    }
    if (nodes.length < 2) return
    var found = formrecFind(joined, { phones: false }), made = []
    for (var f = 0; f < found.length; f++) {
      for (var n = 0; n < nodes.length; n++) {
        var from = Math.max(found[f].start, starts[n]), to = Math.min(found[f].end, starts[n] + nodes[n].data.length)
        var first = found[f].start >= starts[n] && found[f].start < starts[n] + nodes[n].data.length
        var last = found[f].end > starts[n] && found[f].end <= starts[n] + nodes[n].data.length
        if (first && last) break
        if (to > from) {
          var c = addCover({ range: true, node: nodes[n], start: from - starts[n], end: to - starts[n], field: false })
          if (c) made.push(c)
        }
      }
    }
    if (made.length) splitCovers.set(box, made)
  }

  function skipped(node) {
    for (var p = node.parentElement; p; p = p.parentElement) if (SKIP[p.tagName] || p === host) return true
    return false
  }
  // What a mutation adds is scanned before the next paint with a longer budget (a frame that shows an unscanned
  // key is a leak; a slow frame on a page being recorded is not); the rest of a very large insertion waits in the queue.
  function scanTree(top, ms) {
    var deadline = performance.now() + (ms || BUDGET_MS)
    var stack = [top]
    while (stack.length) {
      if (performance.now() > deadline) { for (var q = 0; q < stack.length; q++) enqueue(stack[q]); return }
      var n = stack.pop()
      if (n.nodeType === 3) { scanText(n); continue }
      if (n.nodeType === 11) { for (var d = n.lastChild; d; d = d.previousSibling) stack.push(d); continue }
      if (n.nodeType !== 1 || n === host || SKIP[n.tagName]) continue
      checkField(n)
      var sr = shadowOf.get(n) || n.shadowRoot
      if (sr) { watch(sr); stack.push(sr) }
      for (var c = n.lastChild; c; c = c.previousSibling) stack.push(c)
    }
  }
  function enqueue(n) {
    if (queued.has(n)) return
    queued.add(n); queue.push(n)
    schedule()
  }
  function schedule() {
    if (scheduled) return
    scheduled = true
    setTimeout(flush, 0)
  }
  function flush() {
    scheduled = false
    try {
      var deadline = performance.now() + BUDGET_MS
      while (queue.length && performance.now() < deadline) {
        var n = queue.shift(); queued.delete(n)
        if (n.isConnected || n.nodeType === 11) scanTree(n)
      }
      if (queue.length) schedule()
    } catch (e) {}
  }

  // Page targets the walkthrough listed: all matches, not only the first.
  var ROLE_TAGS = { button: 'button,input[type=button],input[type=submit]', link: 'a[href]', textbox: 'input:not([type]),input[type=text],input[type=email],input[type=search],input[type=tel],input[type=url],textarea', heading: 'h1,h2,h3,h4,h5,h6', checkbox: 'input[type=checkbox]', img: 'img', listitem: 'li', row: 'tr', cell: 'td', combobox: 'select' }
  function esc(s) { return String(s).replace(/(["\\])/g, '\\$1') }
  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase() }
  function matches(hay, want, exact) { hay = norm(hay); want = norm(want); return exact ? hay === want : hay.indexOf(want) >= 0 }
  function resolveTarget(t) {
    var out = []
    try {
      if (t.selector) out = [].slice.call(document.querySelectorAll(t.selector))
      else if (t.testId) out = [].slice.call(document.querySelectorAll('[data-testid="' + esc(t.testId) + '"]'))
      else if (t.role) {
        var sel = '[role="' + esc(t.role) + '"]' + (ROLE_TAGS[t.role] ? ',' + ROLE_TAGS[t.role] : '')
        out = [].slice.call(document.querySelectorAll(sel))
        if (t.name) out = out.filter(function (e) { return matches(e.getAttribute('aria-label') || e.value || e.textContent, t.name, t.exact) })
      } else if (t.label) {
        out = [].slice.call(document.querySelectorAll('label')).filter(function (l) { return matches(l.textContent, t.label, t.exact) }).map(function (l) { return l.control }).filter(Boolean)
        out = out.concat([].slice.call(document.querySelectorAll('[aria-label]')).filter(function (e) { return matches(e.getAttribute('aria-label'), t.label, t.exact) }))
      } else if (t.placeholder) {
        out = [].slice.call(document.querySelectorAll('[placeholder]')).filter(function (e) { return matches(e.getAttribute('placeholder'), t.placeholder, t.exact) })
      } else if (t.text) {
        var walker = document.createTreeWalker(document.documentElement, 4), node, want = norm(t.text)
        while ((node = walker.nextNode())) {
          if (skipped(node)) continue
          var hay = norm(node.data), at = hay.indexOf(want)
          if (at < 0 || (t.exact && hay !== want)) continue
          var raw = node.data, lower = raw.toLowerCase(), pos = lower.indexOf(String(t.text).trim().toLowerCase())
          if (pos >= 0) out.push({ __text: true, node: node, start: pos, end: pos + String(t.text).trim().length })
        }
      }
    } catch (e) {}
    if (typeof t.nth === 'number') out = out[t.nth] ? [out[t.nth]] : []
    return out
  }
  function applyTargets() {
    try {
      for (var i = 0; i < CFG.targets.length; i++) {
        var found = resolveTarget(CFG.targets[i])
        for (var j = 0; j < found.length; j++) {
          var f = found[j]
          if (f.__text) coverRange(f.node, f.start, f.end)
          else if (f.tagName === 'INPUT' || f.tagName === 'TEXTAREA' || f.tagName === 'SELECT') coverElement(f, f.tagName !== 'SELECT')
          else coverElement(f, false)
        }
      }
    } catch (e) {}
  }

  function start() {
    try {
      if (!document.documentElement) return
      ready = true
      if (CFG.auto) scanTree(document.documentElement, 80)
      applyTargets()
    } catch (e) {}
  }

  window.__formrecRedact = { covers: function () { return covers.length } }

  try {
    var nativeAttach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (init) {
      var made = nativeAttach.call(this, init)
      try {
        if (this !== host && shadows.length < 500) { shadows.push(made); shadowOf.set(this, made); watch(made); enqueue(made) }
      } catch (e) {}
      return made
    }
  } catch (e) {}

  try {
    observer = new MutationObserver(function (records) {
      try {
        // Past these counts the records are not read one by one: the whole parent is scanned instead, never skipped.
        if (CFG.auto && records.length > 500) scanTree(document.documentElement, 80)
        for (var i = 0; i < records.length && i < 500; i++) {
          var r = records[i]
          if (r.type === 'childList') {
            if (CFG.auto && r.addedNodes.length > 200 && r.target !== host) { scanTree(r.target, 80); continue }
            for (var k = 0; k < r.addedNodes.length && k < 200; k++) {
              var a = r.addedNodes[k]
              if (a === host) continue
              if (CFG.auto) { if (a.nodeType === 3) { if (r.target !== host && !skipped(a)) scanText(a) } else scanTree(a, 80) }
            }
          } else if (r.type === 'characterData') {
            if (CFG.auto && !skipped(r.target)) scanText(r.target)
          } else if (r.type === 'attributes' && CFG.auto && r.target.nodeType === 1) {
            checkField(r.target)
          }
        }
        if (CFG.targets.length && !targetsPending) { targetsPending = true; setTimeout(function () { targetsPending = false; applyTargets() }, 40) }
      } catch (e) {}
    })
    var attach = function () {
      if (!document.documentElement) return false
      observer.observe(document.documentElement, OBSERVE)
      for (var s = 0; s < shadows.length; s++) watch(shadows[s])
      return true
    }
    if (!attach()) { var wait = new MutationObserver(function () { if (attach()) wait.disconnect() }); wait.observe(document, { childList: true }) }
  } catch (e) {}

  if (CFG.auto) {
    document.addEventListener('input', function (ev) {
      try { var t = ev.composedPath ? ev.composedPath()[0] : ev.target; if (t && t.nodeType === 1) { coverOf.has(t) || checkField(t) } } catch (e) {}
    }, true)
    // A value set by a script raises no event: look at the fields now and then, in shadow roots too.
    setInterval(function () {
      try {
        var scopes = [document]
        for (var s = 0; s < shadows.length; s++) if (shadows[s].host && shadows[s].host.isConnected) scopes.push(shadows[s])
        for (var k = 0; k < scopes.length; k++) {
          var fields = scopes[k].querySelectorAll('input,textarea')
          for (var i = 0; i < fields.length && i < 200; i++) checkField(fields[i])
        }
      } catch (e) {}
    }, 250)
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start()
  start()
})()
`

/**
 * Values the walkthrough itself types that look secret (a key or a card number in a fill or a type step). They are
 * masked wherever the runner writes text, like a named secret, so the saved walkthrough, captions and chapter titles
 * never hold them. The values stay in memory.
 */
export function typedSecrets(walk: Walkthrough): string[] {
  const out = new Set<string>()
  for (const step of walk.steps) {
    const a = step.action
    const typed = a?.kind === 'fill' ? a.value : a?.kind === 'type' ? a.text : undefined
    if (typed) for (const m of findSecrets(typed, { phones: false })) out.add(typed.slice(m.start, m.end))
    if (a?.kind === 'goto') for (const piece of a.url.match(/[^/?#&;=]+/g) ?? []) for (const m of findSecrets(piece, { phones: false })) if (m.kind === 'key' || m.kind === 'card') out.add(piece.slice(m.start, m.end))
    // The person's own words are drawn as the caption (in the overlay, which the page script cannot read) and kept in
    // the chapters and captions: a key or a card number written in them is masked there too. Emails stay: they are
    // often meant to be read ("write to support@...").
    for (const words of [step.say, step.title]) {
      if (words) for (const m of findSecrets(words, { phones: false })) if (m.kind === 'key' || m.kind === 'card') out.add(words.slice(m.start, m.end))
    }
  }
  for (const words of [walk.title, walk.summary, walk.goal]) {
    if (words) for (const m of findSecrets(words, { phones: false })) if (m.kind === 'key' || m.kind === 'card') out.add(words.slice(m.start, m.end))
  }
  return [...out]
}

/** Text with each key, card number and email replaced by a fixed word (never part of the value). */
export function scrubText(text: string): string {
  let out = ''
  let at = 0
  for (const m of findSecrets(text, { phones: false })) {
    out += text.slice(at, m.start) + replacementFor(m.kind)
    at = m.end
  }
  return out + text.slice(at)
}

/**
 * A page address with every part that looks secret replaced by a fixed word: a token in the query or after #, a reset
 * token or an email in the path. Parts are the pieces between / ? # & ; and =, read percent-decoded. The address is
 * stored in chapters (and read by the AI and the share page), so a callback address must not carry a key into them.
 */
export function scrubUrl(url: string): string {
  return url.replace(/[^/?#&;=]+/g, (piece) => {
    let text = piece
    try { text = decodeURIComponent(piece) } catch { /* keep the piece as it is */ }
    const found = findSecrets(text, { phones: false })[0]
    return found ? replacementFor(found.kind).replace(/ /g, '-') : piece
  })
}

export interface RedactConfig {
  /** Cover what looks secret by itself (default true). The walkthrough's own targets are covered either way. */
  auto: boolean
  targets: readonly Target[]
}

/** The script to add with context.addInitScript, before the page's own scripts. */
export function redactScript(config: RedactConfig): string {
  const body = JSON.stringify({ auto: config.auto, targets: pageTargets(config.targets) }).replace(/\u2028|\u2029/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`)
  return BODY.replace('__CONFIG__', () => body)
}

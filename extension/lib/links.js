/*
 * Pure helpers shared by the content scripts, the popup and the tests: no DOM, no chrome.* calls.
 * Loaded as a classic script (content scripts cannot import), so it publishes one global, FormRecLinks.
 *
 * - parsePairing: the code Settings shows, "<port>-ABCD-EFGH".
 * - formrecLink: whether a URL is a FormRec link the extension can play inline (the local player on this computer, or a
 *   share link on an origin FormRec told the extension about), and which recording or page it names.
 * - findFormrecLinks: every such link in a piece of text.
 * - siteOf / composeSelectors: which supported site a page is on, and where its compose boxes are.
 * - insertionFor: the text inserted into a compose box for a new recording (plain text or Markdown, per site).
 */
;(function (root) {
  'use strict'

  var CODE = /^[A-HJ-NP-Z2-9]{8}$/
  var ID = /^[a-z0-9][a-z0-9-]{0,119}$/
  var LOOPBACK = { '127.0.0.1': true, localhost: true }

  /** "51234-ABCD-EFGH" (spaces and case forgiven) -> { port, code } or null. */
  function parsePairing(input) {
    if (typeof input !== 'string') return null
    var parts = input.toUpperCase().replace(/\s+/g, '').split('-').filter(Boolean)
    if (parts.length < 2) return null
    var port = Number(parts[0])
    var code = parts.slice(1).join('')
    if (!/^\d{2,5}$/.test(parts[0]) || port < 1 || port > 65535 || !CODE.test(code)) return null
    return { port: port, code: code }
  }

  function originOf(u) {
    return u.protocol + '//' + u.host
  }

  /**
   * { kind: 'local', id, port } for http://127.0.0.1:<port>/#/f/<id> (or localhost);
   * { kind: 'share', url } for an http(s) link on one of shareOrigins whose path is /s/<slug> or /share/<slug>;
   * null for anything else, including javascript:, data: and links with credentials.
   */
  function formrecLink(href, shareOrigins) {
    var u
    try {
      u = new URL(String(href))
    } catch (e) {
      return null
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password) return null
    if (LOOPBACK[u.hostname] && u.protocol === 'http:') {
      var m = /^#\/f\/([a-z0-9-]+)$/.exec(u.hash)
      if (m && ID.test(m[1]) && (u.pathname === '/' || u.pathname === '')) return { kind: 'local', id: m[1], port: Number(u.port) || 80 }
      return null
    }
    var origins = Array.isArray(shareOrigins) ? shareOrigins : []
    if (origins.indexOf(originOf(u)) === -1) return null
    if (!/^\/(s|share)\/[A-Za-z0-9_-]{4,80}\/?$/.test(u.pathname)) return null
    return { kind: 'share', url: u.href }
  }

  var URLISH = /\bhttps?:\/\/[^\s<>"'`)\]]+/g

  /** Every FormRec link in text, in order, each once: [{ href, link }]. */
  function findFormrecLinks(text, shareOrigins) {
    var seen = {}
    var out = []
    var found = String(text || '').match(URLISH) || []
    for (var i = 0; i < found.length; i += 1) {
      var href = found[i].replace(/[.,;:!?]+$/, '')
      if (seen[href]) continue
      var link = formrecLink(href, shareOrigins)
      if (link) {
        seen[href] = true
        out.push({ href: href, link: link })
      }
    }
    return out
  }

  var SITES = {
    gmail: { host: /^mail\.google\.com$/, markdown: false, compose: ['div[role="textbox"][contenteditable="true"]', 'div[contenteditable="true"][g_editable="true"]'] },
    github: { host: /^github\.com$/, markdown: true, compose: ['textarea[name="comment[body]"]', 'textarea[name="issue[body]"]', 'textarea[name="pull_request[body]"]', 'textarea.js-comment-field', 'textarea[aria-label*="Markdown"]'] },
    gitlab: { host: /^gitlab\.com$/, markdown: true, compose: ['textarea.note-textarea', 'textarea.js-gfm-input', 'div[contenteditable="true"].ProseMirror'] },
    jira: { host: /\.atlassian\.net$/, markdown: false, compose: ['div[contenteditable="true"].ProseMirror', '#ak-editor-textarea'] },
    linear: { host: /^linear\.app$/, markdown: true, compose: ['div[contenteditable="true"].ProseMirror'] },
    hubspot: { host: /^app\.hubspot\.com$/, markdown: false, compose: ['div[contenteditable="true"][role="textbox"]', 'div.public-DraftEditor-content[contenteditable="true"]'] },
    zendesk: { host: /\.zendesk\.com$/, markdown: false, compose: ['div.ck-editor__editable[contenteditable="true"]', 'div[data-test-id="omnicomposer-rich-text-ckeditor"]', 'textarea[name="comment[body]"]'] },
  }

  /** The supported site a host name belongs to, or null. */
  function siteOf(hostname) {
    for (var name in SITES) if (SITES[name].host.test(String(hostname))) return name
    return null
  }

  function composeSelectors(site) {
    return SITES[site] ? SITES[site].compose.slice() : []
  }

  /** What goes into the compose box: Markdown where the site renders it, else the title and the link on one line. */
  function insertionFor(site, title, url) {
    if (!/^https?:\/\//.test(String(url))) return ''
    var clean = String(title || 'FormREC recording').replace(/[\[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'FormREC recording'
    return SITES[site] && SITES[site].markdown ? '[' + clean + '](' + url + ')' : clean + ': ' + url
  }

  root.FormRecLinks = { parsePairing: parsePairing, formrecLink: formrecLink, findFormrecLinks: findFormrecLinks, siteOf: siteOf, composeSelectors: composeSelectors, insertionFor: insertionFor, SITES: Object.keys(SITES) }
})(typeof globalThis !== 'undefined' ? globalThis : self)

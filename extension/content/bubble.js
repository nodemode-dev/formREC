/*
 * The camera bubble, injected into the tab being recorded so it is part of the tab's picture (as in Loom's extension,
 * the bubble lives in the tab it started in). It is a closed shadow root holding an extension frame (bubble.html) that
 * shows the camera; the page cannot read the camera or the frame. The layout (shape, size, corner, mirror) comes from
 * FormRec: the effects feature's bubble layout when it keeps one, else a circle at the bottom left.
 * The page's own layout never moves: the host is position: fixed and takes no space.
 */
;(function () {
  'use strict'
  if (window.__formrecBubble) return
  window.__formrecBubble = true

  var host = null

  function place(el, layout) {
    var size = Math.max(96, Math.min(480, Number(layout.size) || 200))
    var gap = '24px'
    el.style.setProperty('--fr-bubble-size', size + 'px')
    el.style.top = layout.corner.indexOf('top') === 0 ? gap : 'auto'
    el.style.bottom = layout.corner.indexOf('bottom') === 0 ? gap : 'auto'
    el.style.left = /left$/.test(layout.corner) ? gap : 'auto'
    el.style.right = /right$/.test(layout.corner) ? gap : 'auto'
  }

  function show(layout) {
    if (host) return
    var l = Object.assign({ shape: 'circle', size: 200, corner: 'bottom-left', mirror: true, border: true }, layout || {})
    host = document.createElement('formrec-bubble')
    host.setAttribute('data-formrec-bubble', '')
    var height = l.shape === 'landscape' ? 'calc(var(--fr-bubble-size) * 9 / 16)' : 'var(--fr-bubble-size)'
    host.style.cssText = 'position:fixed;z-index:2147483646;width:var(--fr-bubble-size);height:' + height + ';display:block;contain:strict;'
    place(host, l)
    var root = host.attachShadow({ mode: 'closed' })
    var style = document.createElement('style')
    var radius = l.shape === 'circle' ? '50%' : l.shape === 'rounded' ? '18%' : l.shape === 'landscape' ? '6% / 10.667%' : '6px'
    style.textContent =
      ':host{--fr-ring:rgba(255,255,255,.92);--fr-shadow:0 8px 28px rgba(0,0,0,.35);--fr-radius:' + radius + '}' +
      '.frame{position:absolute;inset:0;border:0;width:100%;height:100%;border-radius:var(--fr-radius);box-shadow:var(--fr-shadow);' +
      (l.border ? 'outline:3px solid var(--fr-ring);outline-offset:-3px;' : '') + 'overflow:hidden;background:#000}' +
      '.grip{position:absolute;inset:0;cursor:grab;border-radius:var(--fr-radius)}'
    var frame = document.createElement('iframe')
    frame.className = 'frame'
    frame.setAttribute('allow', 'camera')
    frame.setAttribute('title', 'FormRec camera')
    frame.src = chrome.runtime.getURL('bubble.html') + '?mirror=' + (l.mirror ? '1' : '0')
    var grip = document.createElement('div')
    grip.className = 'grip'
    grip.setAttribute('data-formrec-bubble-grip', '')
    root.append(style, frame, grip)
    // Drag the bubble anywhere in the tab; it stays where it is dropped.
    grip.addEventListener('pointerdown', function (e) {
      var r = host.getBoundingClientRect()
      var dx = e.clientX - r.left
      var dy = e.clientY - r.top
      grip.setPointerCapture(e.pointerId)
      function move(ev) {
        host.style.left = Math.max(0, Math.min(innerWidth - r.width, ev.clientX - dx)) + 'px'
        host.style.top = Math.max(0, Math.min(innerHeight - r.height, ev.clientY - dy)) + 'px'
        host.style.right = 'auto'
        host.style.bottom = 'auto'
      }
      function up() {
        grip.removeEventListener('pointermove', move)
        grip.removeEventListener('pointerup', up)
      }
      grip.addEventListener('pointermove', move)
      grip.addEventListener('pointerup', up)
    })
    document.documentElement.append(host)
  }

  function hide() {
    if (host) host.remove()
    host = null
  }

  chrome.runtime.onMessage.addListener(function (message) {
    if (!message || message.type !== 'formrec-bubble') return
    if (message.show) show(message.layout)
    else hide()
  })
})()

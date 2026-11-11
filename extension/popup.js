/*
 * The toolbar popup: pair with FormRec, choose what to record (this tab, a screen, the camera, audio), Quick Record,
 * stop, and copy the last link. Text is set with textContent only; the panes are static in popup.html.
 */
import './lib/links.js'
import { forget, pair, pairing, x } from './lib/client.js'

const $ = (s) => document.querySelector(s)
const L = globalThis.FormRecLinks
const PREFS = 'formrec.prefs'
let mode = 'tab'
let tabCapture = true

function view(name) {
  document.body.dataset.view = name
  for (const pane of document.querySelectorAll('[data-view-pane]')) pane.hidden = pane.dataset.viewPane !== name
}

function say(slot, text, tone = '') {
  const el = $(slot)
  if (el.textContent !== text) el.textContent = text
  el.dataset.tone = tone
}

async function savePrefs() {
  await chrome.storage.local.set({ [PREFS]: { mode, camera: $('[data-pref="camera"]').checked, mic: $('[data-pref="mic"]').checked, bugReport: $('[data-pref="bugReport"]').checked, keystrokes: $('[data-pref="keystrokes"]').checked } })
}

function showMode(next) {
  mode = next
  for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode))
  $('[data-pref="camera"]').disabled = mode === 'audio'
  // The console and request hook needs the tab itself; a screen, camera or audio take has no tab to read.
  $('[data-pref="bugReport"]').disabled = mode !== 'tab'
  $('[data-pref="keystrokes"]').disabled = mode !== 'tab'
}

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: 'status' })
  tabCapture = Boolean(status?.tabCapture)
  const tabButton = $('[data-mode="tab"]')
  tabButton.disabled = !tabCapture
  if (!tabCapture && mode === 'tab') showMode('screen')
  const recording = Boolean(status?.recording)
  document.body.dataset.recording = String(recording)
  $('[data-record-label]').textContent = recording ? 'Recording' : 'Quick Record'
  $('[data-action="record"]').disabled = recording
  $('[data-action="stop"]').disabled = !recording || status.recording.where !== 'offscreen'
  $('[data-action="pause"]').disabled = !recording || status.recording.where !== 'offscreen'
  if (recording) say('[data-record-status]', `Recording ${status.recording.title}`, 'error')
  const last = status?.last
  if (last?.url) {
    $('[data-last-url]').textContent = last.url
    $('[data-action="copy"]').disabled = false
  }
}

async function recent(p) {
  const list = $('[data-recent]')
  const all = await x(p, 'recordings').catch(() => [])
  const rows = all.slice(0, 3).map((r) => {
    const li = document.createElement('li')
    li.dataset.recentId = r.id
    const name = document.createElement('span')
    name.textContent = r.title
    const open = document.createElement('a')
    open.href = `http://127.0.0.1:${p.port}/#/f/${encodeURIComponent(r.id)}`
    open.target = '_blank'
    open.rel = 'noopener'
    open.textContent = 'Open'
    open.dataset.recentOpen = r.id
    li.append(name, open)
    return li
  })
  list.replaceChildren(...rows)
}

async function showPaired(p) {
  $('[data-popup-server]').textContent = `127.0.0.1:${p.port}`
  view('record')
  await refresh()
  await recent(p)
}

async function init() {
  const prefs = (await chrome.storage.local.get(PREFS))[PREFS]
  if (prefs) {
    showMode(prefs.mode || 'tab')
    $('[data-pref="camera"]').checked = prefs.camera !== false
    $('[data-pref="mic"]').checked = prefs.mic !== false
    $('[data-pref="bugReport"]').checked = prefs.bugReport === true
    $('[data-pref="keystrokes"]').checked = prefs.keystrokes === true
  }
  const p = await pairing()
  if (!p) return view('pair')
  // A token that was revoked in FormRec answers 401: show pairing again.
  try {
    await x(p, 'hello')
  } catch (error) {
    if (error.status === 401) {
      await forget()
      say('[data-pair-status]', 'This browser was unpaired in FormRec. Pair it again.', 'error')
      return view('pair')
    }
    $('[data-popup-server]').textContent = 'FormRec is not running'
  }
  await showPaired(p)
}

$('[data-action="pair"]').addEventListener('click', async () => {
  say('[data-pair-status]', 'Pairing...')
  try {
    const p = await pair($('[data-pair-code]').value, L.parsePairing)
    say('[data-pair-status]', 'Paired.', 'ok')
    await showPaired(p)
  } catch (error) {
    say('[data-pair-status]', error.message, 'error')
  }
})

for (const b of document.querySelectorAll('[data-mode]')) {
  b.addEventListener('click', () => {
    showMode(b.dataset.mode)
    void savePrefs()
  })
}
for (const c of document.querySelectorAll('[data-pref]')) c.addEventListener('change', () => void savePrefs())

$('[data-action="record"]').addEventListener('click', async () => {
  await savePrefs()
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  say('[data-record-status]', mode === 'tab' ? 'Starting...' : 'Opening the recorder...')
  const reply = await chrome.runtime.sendMessage({
    type: 'start', mode, tabId: tab?.id, title: $('[data-record-title]').value.trim(), camera: $('[data-pref="camera"]').checked && mode !== 'audio', mic: $('[data-pref="mic"]').checked,
    bugReport: mode === 'tab' && $('[data-pref="bugReport"]').checked,
    keystrokes: mode === 'tab' && $('[data-pref="keystrokes"]').checked,
  })
  if (!reply?.ok) return say('[data-record-status]', reply?.error ?? 'Could not start.', 'error')
  if (mode !== 'tab') return window.close()
  await refresh()
})

$('[data-action="stop"]').addEventListener('click', async () => {
  say('[data-record-status]', 'Sending the last of the take...')
  const reply = await chrome.runtime.sendMessage({ type: 'stop' })
  if (!reply?.ok) return say('[data-record-status]', reply?.error ?? 'Could not stop.', 'error')
  if (reply.last?.warning) say('[data-record-status]', `Saved, but ${reply.last.warning}`, 'error')
  else say('[data-record-status]', 'Saved in FormRec.', 'ok')
  await refresh()
  const p = await pairing()
  if (p) await recent(p)
})

$('[data-action="pause"]').addEventListener('click', () => void chrome.runtime.sendMessage({ type: 'pause' }))

$('[data-action="copy"]').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('[data-last-url]').textContent)
  say('[data-record-status]', 'Link copied.', 'ok')
})

$('[data-action="allow"]').addEventListener('click', () => void chrome.tabs.create({ url: chrome.runtime.getURL('recorder.html?mode=permissions') }))

$('[data-action="unpair"]').addEventListener('click', async () => {
  await forget()
  say('[data-pair-status]', 'Unpaired. Revoke it in FormRec too if you will not pair again.')
  view('pair')
})

void init()

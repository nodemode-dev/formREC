/*
 * The service worker: starts and stops takes, keeps what is recording, makes the link when a take is saved and hands it
 * to whoever asked (the popup, the Quick Record command, a compose box's FormRec button).
 *
 * Tab recordings run in an offscreen document (chrome.tabCapture + MediaRecorder; a service worker has no media).
 * Screen, camera and audio recordings run in the recorder window (recorder.html), which asks for the screen itself.
 * The camera bubble is injected into the recorded tab, so it is part of the tab's picture (content/bubble.js).
 */
import { pairing, x } from './lib/client.js'

const STATE = 'formrec.recording'
const PREFS = 'formrec.prefs'
const LAST = 'formrec.last'
const ORIGINS = 'formrec.shareOrigins'
const DEFAULT_PREFS = { mode: 'tab', camera: true, mic: true }

const session = chrome.storage.session ?? chrome.storage.local

async function getState() {
  return (await session.get(STATE))[STATE] ?? null
}

async function setState(value) {
  if (value) await session.set({ [STATE]: value })
  else await session.remove(STATE)
  await chrome.action.setBadgeText({ text: value ? 'REC' : '' })
  if (value) await chrome.action.setBadgeBackgroundColor({ color: '#d93a3a' })
}

export async function prefs() {
  return { ...DEFAULT_PREFS, ...((await chrome.storage.local.get(PREFS))[PREFS] ?? {}) }
}

async function ensureOffscreen() {
  if (!chrome.offscreen) throw new Error('This browser cannot record a tab from an extension; choose Screen instead.')
  const has = chrome.runtime.getContexts ? (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0 : false
  if (!has) {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'Record the tab the person chose and upload it to FormRec on this computer.' })
  }
}

async function showBubble(tabId) {
  const p = await pairing()
  const layout = p ? await x(p, 'bubble').catch(() => null) : null
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content/bubble.js'] })
  await chrome.tabs.sendMessage(tabId, { type: 'formrec-bubble', show: true, layout })
}

async function hideBubble(tabId) {
  await chrome.tabs.sendMessage(tabId, { type: 'formrec-bubble', show: false }).catch(() => undefined)
}

/** Record a tab: the popup and the Quick Record command count as the person invoking the extension on it. */
async function startTab(tabId, options) {
  const p = await pairing()
  if (!p) throw new Error('Pair this browser with FormRec first.')
  if (await getState()) throw new Error('Already recording.')
  const tab = await chrome.tabs.get(tabId)
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId })
  await ensureOffscreen()
  if (options.camera) await showBubble(tabId).catch(() => undefined)
  const title = (options.title || tab.title || 'Tab recording').slice(0, 200)
  const reply = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'start', streamId, pairing: p, title, mic: Boolean(options.mic) })
  if (!reply?.ok) {
    if (options.camera) await hideBubble(tabId)
    throw new Error(reply?.error ?? 'The tab could not be recorded.')
  }
  await setState({ where: 'offscreen', tabId, title, startedAt: Date.now(), composeTab: options.composeTab ?? null, camera: Boolean(options.camera) })
  return { ok: true }
}

/** Screen, camera or audio: the recorder window picks the source and records. */
async function openRecorder(mode, options) {
  const p = await pairing()
  if (!p) throw new Error('Pair this browser with FormRec first.')
  const params = new URLSearchParams({ mode })
  if (options.composeTab) params.set('compose', String(options.composeTab))
  if (options.title) params.set('title', options.title)
  if (options.mic === false) params.set('mic', '0')
  if (options.camera === false) params.set('camera', '0')
  await chrome.windows.create({ url: `recorder.html?${params}`, type: 'popup', width: 440, height: 620 })
  return { ok: true }
}

async function stop() {
  const state = await getState()
  if (!state) return { ok: false, error: 'Nothing is recording.' }
  if (state.where !== 'offscreen') return { ok: false, error: 'Stop it in the recorder window.' }
  if (state.camera) await hideBubble(state.tabId)
  const reply = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' })
  await setState(null)
  if (!reply?.ok) return { ok: false, error: reply?.error ?? 'The take did not save.' }
  return saved(reply.recording, state.composeTab)
}

/** A take was saved: make its link (the share feature's, else the player on this computer) and hand it on. */
async function saved(recording, composeTab) {
  const p = await pairing()
  let url = `http://127.0.0.1:${p.port}/#/f/${encodeURIComponent(recording.id)}`
  let via = 'local'
  try {
    const link = await x(p, `recordings/${encodeURIComponent(recording.id)}/share`, { method: 'POST', body: '{}' })
    if (/^https?:\/\//.test(link.url)) {
      url = link.url
      via = link.via
    }
  } catch {
    // keep the local player link
  }
  if (via === 'share') {
    const origin = new URL(url).origin
    const known = (await chrome.storage.local.get(ORIGINS))[ORIGINS] ?? []
    if (!known.includes(origin)) await chrome.storage.local.set({ [ORIGINS]: [...known, origin].slice(-20) })
  }
  const last = { id: recording.id, title: recording.title, url, via, at: Date.now() }
  await chrome.storage.local.set({ [LAST]: last })
  if (composeTab) await chrome.tabs.sendMessage(composeTab, { type: 'formrec-insert', url, title: recording.title }).catch(() => undefined)
  return { ok: true, last }
}

async function quickRecord(tab) {
  if (await getState()) return stop()
  const p = await prefs()
  if (!tab?.id) return { ok: false, error: 'No tab to record.' }
  if (p.mode === 'tab' && chrome.tabCapture) return startTab(tab.id, { camera: p.camera, mic: p.mic })
  return openRecorder(p.mode === 'tab' ? 'screen' : p.mode, { camera: p.camera, mic: p.mic })
}

async function handle(message, sender) {
  switch (message?.type) {
    case 'status':
      return { ok: true, recording: await getState(), last: (await chrome.storage.local.get(LAST))[LAST] ?? null, tabCapture: Boolean(chrome.tabCapture && chrome.offscreen) }
    case 'start':
      if (message.mode === 'tab') return startTab(message.tabId, message)
      return openRecorder(message.mode, message)
    case 'stop':
      return stop()
    case 'pause':
      return chrome.runtime.sendMessage({ target: 'offscreen', type: 'pause' })
    case 'quick-record':
      return quickRecord(message.tabId ? await chrome.tabs.get(message.tabId) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0])
    case 'compose-record': {
      // A compose box's button: Chrome only lets a tab be captured after the person invokes the extension on it, so
      // the recorder window asks for the screen (this tab among the choices) and the link comes back to this tab.
      const p = await prefs()
      return openRecorder(p.mode === 'tab' ? 'screen' : p.mode, { composeTab: sender.tab?.id, title: message.title, camera: p.camera, mic: p.mic })
    }
    case 'recorder-saved':
      return saved(message.recording, message.composeTab ? Number(message.composeTab) : null)
    case 'recorder-state':
      await setState(message.recording ? { where: 'recorder', title: message.title, startedAt: Date.now() } : null)
      return { ok: true }
    case 'share-origins':
      return { ok: true, origins: (await chrome.storage.local.get(ORIGINS))[ORIGINS] ?? [] }
    case 'paired':
      return { ok: true, paired: Boolean(await pairing()) }
    default:
      return undefined
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target === 'offscreen') return false
  const answer = handle(message, sender)
  if (!answer) return false
  answer.then(reply, (error) => reply({ ok: false, error: error.message }))
  return true
})

chrome.commands?.onCommand.addListener((command, tab) => {
  if (command === 'quick-record') void quickRecord(tab).catch(() => undefined)
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void getState().then((s) => (s?.where === 'offscreen' && s.tabId === tabId ? stop() : undefined))
})

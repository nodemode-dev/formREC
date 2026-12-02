/*
 * The service worker: starts and stops takes, keeps what is recording, makes the link when a take is saved and hands it
 * to whoever asked (the popup, the Quick Record command, a compose box's FormRec button).
 *
 * Tab recordings run in an offscreen document (chrome.tabCapture + MediaRecorder; a service worker has no media).
 * Screen, camera and audio recordings run in the recorder window (recorder.html), which asks for the screen itself.
 * The camera bubble is injected into the recorded tab, so it is part of the tab's picture (content/bubble.js).
 */
import { pairing, x } from './lib/client.js'
import { addEntries, deviceInfo, emptyReport, fitReport, pageHook, pageUnhook, redactUrl, relay } from './lib/bugreport.js'
import { addClick, clickCapture, clickLine, clickRelease } from './lib/clicks.js'
import { addKeys, keyHook, keyUnhook } from './lib/keycast.js'

const STATE = 'formrec.recording'
const PREFS = 'formrec.prefs'
const LAST = 'formrec.last'
const ORIGINS = 'formrec.shareOrigins'
const BUG = 'formrec.bugreport'
const KEYS = 'formrec.keys'
const DEFAULT_PREFS = { mode: 'tab', camera: true, mic: true, bugReport: false, keystrokes: false }

const session = chrome.storage.session ?? chrome.storage.local

/*
 * Bug report mode (lib/bugreport.js says what is captured and why this hook and not chrome.debugger). The report grows
 * in storage.session, so a service worker that sleeps between messages loses nothing; writes go one at a time.
 */
let bugQueue = Promise.resolve()
const bugWrite = (change) => (bugQueue = bugQueue.then(async () => {
  const current = (await session.get(BUG))[BUG]
  if (!current) return
  const next = change(current)
  if (next) await session.set({ [BUG]: next })
}).catch(() => undefined))

async function hookTab(tabId, channel) {
  await chrome.scripting.executeScript({ target: { tabId }, func: relay, args: [channel] })
  await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: pageHook, args: [channel] })
}

async function startBugReport(tabId, startedAt) {
  const channel = `formrec-bug-${crypto.randomUUID()}`
  const [probe] = await chrome.scripting.executeScript({ target: { tabId }, func: deviceInfo }).catch(() => [])
  const device = probe?.result ?? {}
  const page = { url: redactUrl(device.url ?? ''), title: device.title ?? '' }
  delete device.url
  delete device.title
  await session.set({ [BUG]: { tabId, channel, report: emptyReport(startedAt, device, page) } })
  await hookTab(tabId, channel)
}

/** The take ended: the report so far (after the last batches), and the hook turned off. */
async function endBugReport() {
  await new Promise((r) => setTimeout(r, 500)) // the relay's last batch (it sends every 400 ms)
  await bugQueue
  const current = (await session.get(BUG))[BUG]
  await session.remove(BUG)
  if (!current) return null
  await chrome.scripting.executeScript({ target: { tabId: current.tabId }, world: 'MAIN', func: pageUnhook, args: [current.channel] }).catch(() => undefined)
  return current.report
}

async function sendBugReport(recordingId, report) {
  const p = await pairing()
  if (!p || !report) return
  await x(p, `recordings/${encodeURIComponent(recordingId)}/bugreport`, { method: 'POST', body: JSON.stringify(fitReport(report)) }).catch(() => undefined)
}

/*
 * Click positions of the recorded tab (lib/clicks.js): kept in storage.session while the take runs, one write at a
 * time, and sent when the take is saved so the recording can zoom to the action.
 */
const CLICKS = 'formrec.clicks'
let clickQueue = Promise.resolve()
const clickWrite = (change) => (clickQueue = clickQueue.then(async () => {
  const current = (await session.get(CLICKS))[CLICKS]
  if (!current) return
  const next = change(current)
  if (next) await session.set({ [CLICKS]: next })
}).catch(() => undefined))

/** Only the tab being recorded, on the channel made for this take, adds a click. */
function recordClick(message, sender) {
  if (message?.type !== 'formrec-click') return
  clickWrite((current) => {
    const line = current.channel === message.channel && current.tabId === sender?.tab?.id ? clickLine(message, current.startedAt) : null
    return line ? { ...current, lines: addClick(current.lines, line) } : null
  })
}

async function startClickLog(tabId, startedAt) {
  const channel = `formrec-click-${crypto.randomUUID()}`
  await session.set({ [CLICKS]: { tabId, channel, startedAt, lines: [] } })
  await chrome.scripting.executeScript({ target: { tabId }, func: clickCapture, args: [channel] })
}

/** The take ended: the lines so far, and the page told to stop reporting. */
async function endClickLog() {
  await new Promise((r) => setTimeout(r, 150))
  await clickQueue
  const current = (await session.get(CLICKS))[CLICKS]
  await session.remove(CLICKS)
  if (!current) return []
  await chrome.scripting.executeScript({ target: { tabId: current.tabId }, func: clickRelease, args: [current.channel] }).catch(() => undefined)
  return current.lines
}

async function sendClicks(recordingId, lines) {
  const p = await pairing()
  if (!p || !lines.length) return
  await x(p, `recordings/${encodeURIComponent(recordingId)}/clicks`, { method: 'POST', body: JSON.stringify({ clicks: lines }) }).catch(() => undefined)
}

/*
 * Keystrokes (lib/keycast.js says what is kept and what never is). Shortcuts and named keys of the recorded tab grow in
 * storage.session; writes go one at a time; at the end of the take they are sent to FormRec with the recording.
 */
let keyQueue = Promise.resolve()
const keyWrite = (change) => (keyQueue = keyQueue.then(async () => {
  const current = (await session.get(KEYS))[KEYS]
  if (!current) return
  const next = change(current)
  if (next) await session.set({ [KEYS]: next })
}).catch(() => undefined))

async function startKeys(tabId, startedAt) {
  const channel = `formrec-keys-${crypto.randomUUID()}`
  await session.set({ [KEYS]: { tabId, channel, startedAt, keys: [] } })
  await chrome.scripting.executeScript({ target: { tabId }, func: keyHook, args: [channel] })
}

/** The take ended: the keys so far (after the last batch), and the hook turned off. */
async function endKeys() {
  await new Promise((r) => setTimeout(r, 500)) // the hook's last batch (it sends every 400 ms)
  await keyQueue
  const current = (await session.get(KEYS))[KEYS]
  await session.remove(KEYS)
  if (!current) return null
  await chrome.scripting.executeScript({ target: { tabId: current.tabId }, func: keyUnhook, args: [current.channel] }).catch(() => undefined)
  return current.keys
}

async function sendKeys(recordingId, keys) {
  const p = await pairing()
  if (!p || !keys || keys.length === 0) return
  await x(p, `recordings/${encodeURIComponent(recordingId)}/keys`, { method: 'POST', body: JSON.stringify({ keys }) }).catch(() => undefined)
}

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
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'Record the tab the person chose and upload it to FormREC on this computer.' })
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
  if (!p) throw new Error('Pair this browser with FormREC first.')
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
  const startedAt = typeof reply.startedAt === 'number' ? reply.startedAt : Date.now()
  const bugReport = Boolean(options.bugReport)
  const keystrokes = Boolean(options.keystrokes)
  await setState({ where: 'offscreen', tabId, title, startedAt, composeTab: options.composeTab ?? null, camera: Boolean(options.camera), bugReport, keystrokes })
  // A page that refuses scripts (the Web Store, chrome:// pages) records without a report; the take goes on.
  if (bugReport) await startBugReport(tabId, startedAt).catch(() => undefined)
  await startClickLog(tabId, startedAt).catch(() => undefined)
  if (keystrokes) await startKeys(tabId, startedAt).catch(() => undefined)
  return { ok: true, bugReport, keystrokes }
}

/** Screen, camera or audio: the recorder window picks the source and records. */
async function openRecorder(mode, options) {
  const p = await pairing()
  if (!p) throw new Error('Pair this browser with FormREC first.')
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
  const report = state.bugReport ? await endBugReport() : null
  const clicks = await endClickLog().catch(() => [])
  const keys = state.keystrokes ? await endKeys() : null
  const reply = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' })
  await setState(null)
  if (!reply?.ok) return { ok: false, error: reply?.error ?? 'The take did not save.' }
  if (report) await sendBugReport(reply.recording.id, report)
  await sendClicks(reply.recording.id, clicks)
  if (keys) await sendKeys(reply.recording.id, keys)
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
  const last = { id: recording.id, title: recording.title, url, via, at: Date.now(), ...(recording.warning ? { warning: recording.warning } : {}) }
  await chrome.storage.local.set({ [LAST]: last })
  if (composeTab) await chrome.tabs.sendMessage(composeTab, { type: 'formrec-insert', url, title: recording.title }).catch(() => undefined)
  return { ok: true, last }
}

async function quickRecord(tab) {
  if (await getState()) return stop()
  const p = await prefs()
  if (!tab?.id) return { ok: false, error: 'No tab to record.' }
  if (p.mode === 'tab' && chrome.tabCapture) return startTab(tab.id, { camera: p.camera, mic: p.mic, bugReport: p.bugReport, keystrokes: p.keystrokes })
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
    case 'formrec-bug':
      // Only the tab being recorded, on the channel made for this take, adds to the report.
      bugWrite((current) => (current.channel === message.channel && current.tabId === sender.tab?.id && Array.isArray(message.entries)
        ? { ...current, report: addEntries(current.report, message.entries.slice(0, 200)) } : null))
      return Promise.resolve({ ok: true })
    case 'formrec-click':
      recordClick(message, sender)
      return Promise.resolve({ ok: true })
    case 'formrec-keys':
      // Only the tab being recorded, on the channel made for this take, adds keys.
      keyWrite((current) => (current.channel === message.channel && current.tabId === sender.tab?.id && Array.isArray(message.keys)
        ? { ...current, keys: addKeys(current.keys, message.keys.slice(0, 100), current.startedAt) } : null))
      return Promise.resolve({ ok: true })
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
  if (command === 'quick-record') void quickRecord(tab).catch(failed)
})

/** A take that did not start from the keyboard has no popup to say why: the badge shows ERR and the title says what. */
async function failed(error) {
  console.error('FormRec:', error?.message ?? error)
  await chrome.action.setBadgeText({ text: 'ERR' })
  await chrome.action.setBadgeBackgroundColor({ color: '#d93a3a' })
  await chrome.action.setTitle({ title: `FormREC: ${error?.message ?? 'the take did not start'}` })
}

// A navigation in the recorded tab loads a new page without the hook: hook it again (the same site only; activeTab
// does not reach a page on another site, so that part of the take has no report, which the panel says).
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status !== 'complete') return
  void session.get(BUG).then((got) => {
    const current = got[BUG]
    if (current?.tabId === tabId) void hookTab(tabId, current.channel).catch(() => undefined)
  })
  void session.get(CLICKS).then((got) => {
    const current = got[CLICKS]
    if (current?.tabId === tabId) void chrome.scripting.executeScript({ target: { tabId }, func: clickCapture, args: [current.channel] }).catch(() => undefined)
  })
})

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status !== 'complete') return
  void session.get(KEYS).then((got) => {
    const current = got[KEYS]
    if (current?.tabId === tabId) void chrome.scripting.executeScript({ target: { tabId }, func: keyHook, args: [current.channel] }).catch(() => undefined)
  })
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void getState().then((s) => (s?.where === 'offscreen' && s.tabId === tabId ? stop() : undefined))
})

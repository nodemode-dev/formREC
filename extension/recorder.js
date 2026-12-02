/*
 * The recorder window: screen (a window, a screen or a tab, picked by the browser), camera, or audio, recorded into
 * FormRec while it records. Also the page that asks for the camera and microphone once (?mode=permissions), since an
 * offscreen document and the bubble frame cannot ask for themselves.
 */
import { pairing } from './lib/client.js'
import { Take } from './lib/record.js'

const $ = (s) => document.querySelector(s)
const params = new URLSearchParams(location.search)
const mode = ['screen', 'camera', 'audio', 'permissions'].includes(params.get('mode')) ? params.get('mode') : 'screen'
const wantMic = params.get('mic') !== '0'
const wantCamera = params.get('camera') !== '0'
const composeTab = params.get('compose')
const HEADINGS = { screen: 'Record a screen, window or tab', camera: 'Record your camera', audio: 'Record audio', permissions: 'Allow camera and microphone' }
let take = null

function say(text, tone = '') {
  const el = $('[data-recorder-status]')
  if (el.textContent !== text) el.textContent = text
  el.dataset.tone = tone
}

$('[data-recorder-heading]').textContent = HEADINGS[mode]
$('[data-recorder-title]').value = params.get('title') ?? ''
if (mode === 'permissions') {
  $('[data-recorder="start"]').textContent = 'Allow'
  $('[data-recorder="pause"]').hidden = true
  $('[data-recorder="stop"]').hidden = true
  $('[data-recorder-title]').closest('label').hidden = true
  $('[data-recorder-note]').textContent = 'The browser asks once; the camera bubble and the microphone then work in every recording.'
}

async function sources() {
  const out = {}
  const stopAll = () => Object.values(out).forEach((s) => s.getTracks().forEach((t) => t.stop()))
  try {
    if (mode === 'screen') out.screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true })
    if ((mode === 'camera' || (mode === 'screen' && wantCamera))) {
      out.camera = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: false }).catch((e) => (mode === 'camera' ? Promise.reject(e) : undefined))
    }
    if (wantMic || mode === 'audio') {
      out.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).catch((e) => (mode === 'audio' ? Promise.reject(e) : undefined))
    }
  } catch (error) {
    stopAll()
    throw error
  }
  for (const k of Object.keys(out)) if (!out[k]) delete out[k]
  return out
}

$('[data-recorder="start"]').addEventListener('click', async () => {
  if (mode === 'permissions') {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: true })
      s.getTracks().forEach((t) => t.stop())
      say('Allowed. You can close this tab.', 'ok')
    } catch (error) {
      say(`Not allowed: ${error.message}`, 'error')
    }
    return
  }
  const p = await pairing()
  if (!p) return say('Pair this browser with FormREC first (the toolbar button).', 'error')
  try {
    const streams = await sources()
    $('[data-recorder-preview]').srcObject = streams.screen ?? streams.camera ?? null
    take = new Take(p, $('[data-recorder-title]').value.trim() || HEADINGS[mode], mode, streams, () => {
      const s = take.state()
      say(`${s.chunks} chunks, ${(s.bytes / 1e6).toFixed(1)} MB sent${s.error ? ` (retrying: ${s.error})` : ''}`)
    })
    await take.start()
    // The browser's own "Stop sharing" ends the take as well.
    streams.screen?.getVideoTracks()[0]?.addEventListener('ended', () => void stop())
    await chrome.runtime.sendMessage({ type: 'recorder-state', recording: true, title: take.title })
    $('[data-recorder="start"]').disabled = true
    $('[data-recorder="pause"]').disabled = false
    $('[data-recorder="stop"]').disabled = false
    say('Recording', 'error')
  } catch (error) {
    take = null
    say(`Could not start: ${error.message}`, 'error')
  }
})

$('[data-recorder="pause"]').addEventListener('click', async () => {
  if (!take) return
  await take.pause()
  $('[data-recorder="pause"]').textContent = take.paused ? 'Resume' : 'Pause'
})

async function stop() {
  if (!take) return
  const current = take
  take = null
  $('[data-recorder="stop"]').disabled = true
  $('[data-recorder="pause"]').disabled = true
  say('Sending the last of the take...')
  try {
    const recording = await current.stop()
    const reply = await chrome.runtime.sendMessage({ type: 'recorder-saved', recording, composeTab })
    await chrome.runtime.sendMessage({ type: 'recorder-state', recording: false })
    if (recording.warning) say(`Saved, but ${recording.warning}`, 'error')
    else say(composeTab ? 'Saved; the link is in your message.' : `Saved: ${reply?.last?.url ?? recording.id}`, 'ok')
    if (composeTab && !recording.warning) setTimeout(() => window.close(), 1200)
  } catch (error) {
    say(`Saving failed: ${error.message}`, 'error')
  }
}

$('[data-recorder="stop"]').addEventListener('click', () => void stop())

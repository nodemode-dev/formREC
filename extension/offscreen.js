/*
 * The offscreen document: turns the tab's capture id into a stream, keeps the tab audible while it records (capturing
 * a tab mutes it otherwise), adds the microphone when asked, and records the take into FormRec (lib/record.js).
 */
import { Take } from './lib/record.js'

let take = null
let playback = null

async function start(message) {
  if (take) throw new Error('Already recording.')
  const tab = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: message.streamId } },
    video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: message.streamId, maxWidth: 1920, maxHeight: 1080, maxFrameRate: 30 } },
  })
  if (tab.getAudioTracks().length > 0) {
    playback = new AudioContext()
    playback.createMediaStreamSource(tab).connect(playback.destination)
  }
  const streams = { screen: tab }
  if (message.mic) {
    // Works once the person allowed the microphone for the extension (the popup's Allow button opens that page).
    streams.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).catch(() => undefined)
  }
  take = new Take(message.pairing, message.title, 'screen', streams)
  try {
    await take.start()
  } catch (error) {
    for (const s of Object.values(streams)) s?.getTracks().forEach((t) => t.stop())
    take = null
    throw error
  }
  return { ok: true, session: take.session, mic: Boolean(streams.mic), startedAt: take.startedAt }
}

async function stop() {
  if (!take) throw new Error('Nothing is recording.')
  const current = take
  take = null
  const recording = await current.stop()
  await playback?.close().catch(() => undefined)
  playback = null
  return { ok: true, recording }
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.target !== 'offscreen') return false
  const run = message.type === 'start' ? start(message) : message.type === 'stop' ? stop() : message.type === 'pause' ? take?.pause().then(() => ({ ok: true })) : message.type === 'state' ? Promise.resolve({ ok: true, ...(take?.state() ?? {}), recorders: take?.recorders() ?? [] }) : null
  if (!run) return false
  run.then(reply, (error) => reply({ ok: false, error: error.message }))
  return true
})

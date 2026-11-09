/**
 * The person's recorder: share a screen (and a microphone), talk, drop marks
 * at each step, stop, and the recording becomes a froom.
 */
import { api, type MarkInput } from './api.js'
import { clock, h } from './dom.js'

const MIME = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']

interface Session {
  recorder: MediaRecorder
  chunks: Blob[]
  streams: MediaStream[]
  audio?: AudioContext
  t0: number
}

export function recorderView(): HTMLElement {
  let session: Session | undefined
  let marks: MarkInput[] = []
  const title = h('input', { placeholder: 'What this walkthrough shows', value: '' }) as HTMLInputElement
  const useMic = h('input', { type: 'checkbox', checked: true, style: 'width:auto' }) as HTMLInputElement
  const status = h('span', { class: 'muted' }, 'Ready.')
  const markTitle = h('input', { placeholder: 'Step title' }) as HTMLInputElement
  const markSay = h('input', { placeholder: 'What you are pointing at (optional)' }) as HTMLInputElement
  const markRoute = h('input', { placeholder: 'Route or screen, like /settings (optional)' }) as HTMLInputElement
  const markCode = h('textarea', { placeholder: 'Code, one per line: src/app.ts:42, src/app.ts:10-30, src/app.ts#handler -- note' }) as HTMLTextAreaElement
  const list = h('ol', { class: 'marks' })
  const start = h('button', { class: 'primary' }, 'Share screen and record') as HTMLButtonElement
  const mark = h('button', { disabled: true }, 'Mark step (M)') as HTMLButtonElement
  const stop = h('button', { disabled: true }, 'Stop and save') as HTMLButtonElement

  const setRecording = (on: boolean): void => {
    start.disabled = on
    mark.disabled = !on
    stop.disabled = !on
  }
  const addMark = (): void => {
    if (!session) return
    const atMs = Math.round(performance.now() - session.t0)
    const entry: MarkInput = {
      title: markTitle.value.trim() || `Step ${marks.length + 1}`,
      say: markSay.value.trim(),
      atMs,
      ui: markRoute.value.trim() ? { route: markRoute.value.trim() } : undefined,
      code: markCode.value.split('\n').map((l) => l.trim()).filter(Boolean),
    }
    marks = [...marks, entry]
    list.append(h('li', {}, `${clock(atMs)} ${entry.title}${entry.code.length ? ` (${entry.code.length} code)` : ''}`))
    for (const input of [markTitle, markSay, markRoute, markCode]) input.value = ''
  }

  start.addEventListener('click', async () => {
    try {
      session = await begin(useMic.checked, () => stop.click())
      marks = []
      list.replaceChildren()
      setRecording(true)
      status.textContent = 'Recording. Mark each step as you reach it.'
    } catch (error) {
      status.textContent = `Could not start: ${(error as Error).message}`
    }
  })
  mark.addEventListener('click', addMark)
  stop.addEventListener('click', async () => {
    const current = session
    if (!current) return
    session = undefined
    setRecording(false)
    status.textContent = 'Saving...'
    try {
      const { blob, durationMs } = await finish(current)
      const name = title.value.trim() || 'Recording'
      const { id } = await api.upload(name, blob)
      await api.finish(id, { title: name, summary: '', durationMs, marks })
      location.hash = `#/f/${id}`
    } catch (error) {
      status.textContent = `Saving failed: ${(error as Error).message}`
    }
  })
  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement
    if (start.isConnected && session && !typing && e.key.toLowerCase() === 'm') addMark()
  })

  return h('section', {},
    h('h1', {}, 'Record a walkthrough'),
    h('div', { class: 'panel' },
      h('label', {}, 'Title'), title,
      h('div', { class: 'row', style: 'margin-top:10px' }, useMic, h('span', {}, 'Record my microphone')),
      h('div', { class: 'row', style: 'margin-top:12px' }, start, mark, stop, status),
    ),
    h('div', { class: 'panel', style: 'margin-top:12px' },
      h('strong', {}, 'Next mark'),
      h('p', { class: 'muted' }, 'Fill these in before you press Mark step; they attach to the moment you press it.'),
      h('label', {}, 'Step'), markTitle,
      h('label', {}, 'Note'), markSay,
      h('label', {}, 'UI'), markRoute,
      h('label', {}, 'Code'), markCode,
      list,
    ),
  )
}

async function begin(withMic: boolean, onEnded: () => void): Promise<Session> {
  const screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true })
  const streams = [screen]
  const tracks: MediaStreamTrack[] = [...screen.getVideoTracks()]
  let audio: AudioContext | undefined
  const mic = withMic ? await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => undefined) : undefined
  if (mic) streams.push(mic)
  const sources = streams.filter((s) => s.getAudioTracks().length > 0)
  if (sources.length > 0) {
    audio = new AudioContext()
    const mix = audio.createMediaStreamDestination()
    for (const s of sources) audio.createMediaStreamSource(s).connect(mix)
    tracks.push(...mix.stream.getAudioTracks())
  }
  screen.getVideoTracks()[0]?.addEventListener('ended', onEnded)
  const mimeType = MIME.find((m) => MediaRecorder.isTypeSupported(m)) ?? ''
  const recorder = new MediaRecorder(new MediaStream(tracks), mimeType ? { mimeType } : {})
  const chunks: Blob[] = []
  recorder.addEventListener('dataavailable', (e) => { if (e.data.size > 0) chunks.push(e.data) })
  recorder.start(1000)
  return { recorder, chunks, streams, audio, t0: performance.now() }
}

function finish(s: Session): Promise<{ blob: Blob; durationMs: number }> {
  const durationMs = Math.round(performance.now() - s.t0)
  return new Promise((resolve) => {
    s.recorder.addEventListener('stop', () => {
      for (const stream of s.streams) stream.getTracks().forEach((t) => t.stop())
      void s.audio?.close()
      resolve({ blob: new Blob(s.chunks, { type: 'video/webm' }), durationMs })
    }, { once: true })
    s.recorder.stop()
  })
}

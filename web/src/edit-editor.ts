/**
 * The editor, at #/edit/<id>: the recording plays as edited (cut spans skipped) or as recorded, over a timeline of
 * its kept spans with the filmstrip and the waveform, trim handles, split, delete and keep a selection, clips stitched
 * from other recordings or files, the transcript to cut by words, filler and pause suggestions, enhancements (noise,
 * frame, music, burnt-in captions, replaced speech), the thumbnail and GIF preview, versions, and the export.
 *
 * Everything is built before the view is returned, so the first frame is complete; later changes update text,
 * attributes and the contents of fixed-size boxes only (CLAUDE.md, zero layout shift).
 */
import { api, type Recording } from './api.js'
import { h } from './dom.js'
import { Timeline, scanDuration, type Lane } from './sync.js'
import { button, icon, length } from './view-kit.js'
import { editApi, follow as followJob, type EditInfo, type Status, type Suggestion } from './edit-api.js'
import { clockMs, follow, kept, segLength, starts, toEdited, toSource, total, type Segment } from './edit-logic.js'
import { voiceoverLanes } from './voiceover-panel.js'

type Busy = <T>(what: string, work: () => Promise<T>) => Promise<T | undefined>

export async function editView(id: string): Promise<HTMLElement> {
  const [rec, first, status, library] = await Promise.all([
    api.get(id),
    editApi.get(id),
    editApi.status().catch((): Status | null => null),
    api.list().catch((): Recording[] => []),
  ])
  let info: EditInfo = first
  const leave = new AbortController()
  window.addEventListener('formrec:leave', () => leave.abort(), { once: true })
  const media = (file: string): string => api.media(id, file)

  // The status line: FFmpeg found or what to install, said once, in a slot that always exists.
  const note = h('p', { class: 'edit-note', 'data-edit-note': '', role: 'status' }, '')
  const say = (text: string): void => { note.textContent = text }
  const ffmpegLine = h('span', { class: `edit-ffmpeg${status?.ffmpeg.found ? '' : ' is-missing'}`, 'data-edit-ffmpeg': status?.ffmpeg.found ? 'found' : 'missing' },
    icon(status?.ffmpeg.found ? 'check' : 'warn', 12),
    status?.ffmpeg.found
      ? `FFmpeg ${status.ffmpeg.version ?? ''}`.trim()
      : 'FFmpeg was not found: editing is saved, but exports, pauses, thumbnails and the waveform need FFmpeg (install it or set FORMREC_FFMPEG).')
  const busy: Busy = async (what, work) => {
    root.dataset['editBusy'] = what
    say(`${what}...`)
    try {
      const out = await work()
      say('')
      return out
    } catch (error) {
      say((error as Error).message)
      return undefined
    } finally {
      delete root.dataset['editBusy']
    }
  }

  // ---- the preview: the recording's own media, kept in step by the player's Timeline ----
  const tracks = rec.tracks ?? []
  const lanes: Lane[] = []
  const stageParts: HTMLElement[] = []
  const mainTrack = tracks.find((t) => t.file === rec.video)
  const videoFile = tracks.length === 0 ? rec.video ?? 'video.webm' : mainTrack?.file
  if (videoFile) {
    const v = h('video', { class: 'edit-video', 'data-edit-video': '', preload: 'auto', playsinline: true, src: media(videoFile) }) as HTMLVideoElement
    scanDuration(v)
    lanes.push({ el: v, offsetMs: mainTrack?.offsetMs ?? 0 })
    stageParts.push(v)
  } else stageParts.push(h('div', { class: 'edit-audio-stage' }, icon('wave', 40)))
  const bubble = mainTrack?.kind === 'screen' ? tracks.find((t) => t.host && t.kind === 'camera') : undefined
  if (bubble) {
    const b = h('video', { class: 'edit-bubble', muted: true, playsinline: true, preload: 'auto', src: media(bubble.file) }) as HTMLVideoElement
    lanes.push({ el: b, offsetMs: bubble.offsetMs })
    stageParts.push(b)
  }
  for (const t of tracks.filter((x) => x.kind === 'mic')) {
    const a = h('audio', { preload: 'auto', src: media(t.file) }) as HTMLAudioElement
    a.hidden = true
    lanes.push({ el: a, offsetMs: t.offsetMs })
    stageParts.push(a)
  }
  if (lanes.length === 0) throw new Error('This recording has no media to edit.')
  for (const lane of await voiceoverLanes(id, media, [...lanes], leave.signal)) { lanes.push(lane); stageParts.push(lane.el) }
  const timeline = new Timeline(lanes)
  const lead = lanes[0]!.el

  let mode: 'edited' | 'original' = 'edited'
  const modeBtn = h('button', { type: 'button', class: 'edit-mode', 'data-edit-mode': mode, 'aria-pressed': 'true', title: 'Play the edit, or the recording as recorded' }, 'Edited')
  modeBtn.addEventListener('click', () => {
    mode = mode === 'edited' ? 'original' : 'edited'
    modeBtn.dataset['editMode'] = mode
    modeBtn.setAttribute('aria-pressed', String(mode === 'edited'))
    modeBtn.textContent = mode === 'edited' ? 'Edited' : 'Original'
    drawTime()
  })
  const stage = h('div', { class: 'edit-stage', 'data-edit-stage': '' }, ...stageParts, modeBtn)

  // ---- transport ----
  const segs = (): Segment[] => info.state.segments
  let index = -1
  const editedNow = (): number => (mode === 'edited' ? toEdited(segs(), timeline.ms, index) ?? 0 : timeline.ms)
  const totalNow = (): number => (mode === 'edited' ? total(segs()) : rec.durationMs)
  const clockEl = h('span', { class: 'edit-clock', 'data-edit-clock': '' }, `0:00.0 / ${clockMs(total(segs()))}`)
  const playIcon = h('span', { class: 'edit-play-icon' }, icon('play', 14))
  const play = h('button', { type: 'button', class: 'rv-iconbtn edit-play', 'data-edit-play': '', 'aria-label': 'Play or pause' }, playIcon)
  play.addEventListener('click', () => {
    if (lead.paused) {
      if (mode === 'edited') {
        const r = follow(segs(), index, timeline.ms)
        index = r.index
        if (r.end) { index = segs().findIndex((s) => s.source === 'self'); timeline.seek(segs()[index]?.startMs ?? 0); return }
        if (r.seekTo !== undefined) { timeline.seek(r.seekTo); return }
      }
      void lead.play().catch(() => undefined)
    } else lead.pause()
  })
  lead.addEventListener('play', () => { playIcon.replaceChildren(icon('pause', 14)); tick() })
  lead.addEventListener('pause', () => playIcon.replaceChildren(icon('play', 14)))
  // Seamless skipping: checked every frame while playing, not four times a second.
  const tick = (): void => {
    if (leave.signal.aborted || lead.paused) return
    if (mode === 'edited') {
      const r = follow(segs(), index, timeline.ms)
      index = r.index
      if (r.end) lead.pause()
      else if (r.seekTo !== undefined) timeline.seek(r.seekTo)
    }
    drawTime()
    requestAnimationFrame(tick)
  }
  const seekEdited = (t: number): void => {
    if (mode === 'original') { timeline.seek(t); lead.pause(); drawTime(); return }
    const where = toSource(segs(), Math.max(0, Math.min(t, total(segs()) - 1)))
    index = where.index
    if (where.ms !== undefined) { timeline.seek(where.ms); lead.pause() }
    else say('This part is a clip from elsewhere: it plays in the export, not in this preview.')
    playheadAt(t)
    drawTime()
  }

  const zoom = h('input', { type: 'range', min: '1', max: '50', step: '1', value: '1', class: 'edit-zoom', 'data-edit-zoom': '', 'aria-label': 'Zoom the timeline' }) as HTMLInputElement
  const split = button('Split', 'scissors', { 'data-edit-split': '', title: 'Split the clip at the playhead' })
  const del = button('Delete', 'trash', { 'data-edit-delete': '', title: 'Delete the selected range', disabled: true })
  const keep = button('Keep', 'check', { 'data-edit-keep': '', title: 'Keep only the selected range (trim)', disabled: true })
  const undo = button('Undo', 'back', { 'data-edit-undo': '', title: 'Back to the previous version' })
  const transport = h('div', { class: 'edit-transport', 'data-edit-transport': '' }, play, clockEl, h('span', { class: 'edit-grow' }), split, del, keep, undo,
    h('label', { class: 'edit-zoom-label' }, icon('sort', 12), zoom))

  // ---- the timeline ----
  const blocks = h('div', { class: 'edit-blocks', 'data-edit-blocks': '' })
  const wave = h('canvas', { class: 'edit-wave', 'data-edit-wave': '', width: '1200', height: '48' }) as HTMLCanvasElement
  const selection = h('div', { class: 'edit-selection', 'data-edit-selection': '' })
  const playhead = h('div', { class: 'edit-playhead', 'data-edit-playhead': '' })
  const handleStart = h('div', { class: 'edit-handle is-start', 'data-edit-handle': 'start', role: 'slider', 'aria-label': 'Trim the start', tabindex: '0' })
  const handleEnd = h('div', { class: 'edit-handle is-end', 'data-edit-handle': 'end', role: 'slider', 'aria-label': 'Trim the end', tabindex: '0' })
  const inner = h('div', { class: 'edit-inner' }, blocks, wave, selection, playhead, handleStart, handleEnd)
  const scroller = h('div', { class: 'edit-timeline', 'data-edit-timeline': '' }, inner)
  let sel: [number, number] | null = null
  let peaks: number[] = []
  let strip: string | undefined

  const pct = (t: number): string => `${(t / Math.max(1, total(segs()))) * 100}%`
  const playheadAt = (t: number): void => { playhead.style.left = pct(t) }
  const drawSelection = (): void => {
    selection.hidden = false
    selection.classList.toggle('is-on', sel !== null)
    if (sel) {
      const [a, b] = sel[0] <= sel[1] ? sel : [sel[1], sel[0]]
      selection.style.left = pct(a)
      selection.style.width = pct(b - a)
    }
    del.disabled = sel === null
    keep.disabled = sel === null
  }
  const drawTime = (): void => {
    const t = editedNow()
    clockEl.textContent = `${clockMs(t)} / ${clockMs(totalNow())}`
    if (mode === 'edited') playheadAt(t)
  }
  const tAt = (clientX: number): number => {
    const box = inner.getBoundingClientRect()
    return Math.max(0, Math.min(1, (clientX - box.left) / Math.max(1, box.width))) * total(segs())
  }

  function drawWave(): void {
    const w = Math.max(300, Math.round(inner.clientWidth || 1200))
    if (wave.width !== w) wave.width = w
    const ctx = wave.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, wave.width, wave.height)
    ctx.fillStyle = getComputedStyle(wave).color
    const all = segs()
    const T = total(all)
    for (let x = 0; x < wave.width; x++) {
      const where = toSource(all, (x / wave.width) * T)
      let p = 0.04
      if (where.ms !== undefined && peaks.length > 0) p = peaks[Math.min(peaks.length - 1, Math.floor((where.ms / Math.max(1, rec.durationMs)) * peaks.length))] ?? 0
      const hgt = Math.max(1, p * (wave.height - 4))
      ctx.fillRect(x, (wave.height - hgt) / 2, 1, hgt)
    }
  }

  function drawBlocks(): void {
    const all = segs()
    const at = starts(all)
    const T = total(all)
    blocks.replaceChildren(...all.map((s, i) => {
      const label = s.source === 'self' ? '' : s.source === 'recording' ? s.title ?? s.recordingId : s.name ?? 'Clip'
      const b = h('div', { class: `edit-block is-${s.source}`, 'data-edit-seg': String(i), title: `${clockMs(segLength(s))}${label ? ` ${label}` : ''}` },
        label ? h('span', { class: 'edit-block-label' }, label) : null)
      b.style.left = `${(at[i]! / Math.max(1, T)) * 100}%`
      b.style.width = `${(segLength(s) / Math.max(1, T)) * 100}%`
      if (strip && s.source === 'self') {
        // The filmstrip covers the whole recording; each span shows its own part of it.
        const scale = 100 * (rec.durationMs / Math.max(1, segLength(s)))
        b.style.backgroundImage = `url("${strip}")`
        b.style.backgroundSize = `${scale}% 100%`
        b.style.backgroundPosition = `${rec.durationMs - segLength(s) > 0 ? (s.startMs / (rec.durationMs - segLength(s))) * 100 : 0}% 0`
      }
      return b
    }))
    drawWave()
  }

  let drag: { kind: 'select' | 'start' | 'end'; from: number; moved: boolean } | null = null
  inner.addEventListener('pointerdown', (e) => {
    const handle = (e.target as HTMLElement).closest<HTMLElement>('[data-edit-handle]')?.dataset['editHandle']
    const t = tAt(e.clientX)
    drag = { kind: handle === 'start' ? 'start' : handle === 'end' ? 'end' : 'select', from: t, moved: false }
    inner.setPointerCapture(e.pointerId)
  })
  inner.addEventListener('pointermove', (e) => {
    if (!drag) return
    const t = tAt(e.clientX)
    if (Math.abs(t - drag.from) > total(segs()) / 400) drag.moved = true
    if (!drag.moved) return
    sel = drag.kind === 'select' ? [drag.from, t] : drag.kind === 'start' ? [0, t] : [t, total(segs())]
    drawSelection()
  })
  inner.addEventListener('pointerup', (e) => {
    const d = drag
    drag = null
    if (!d) return
    const t = tAt(e.clientX)
    if (!d.moved) { if (d.kind === 'select') { sel = null; drawSelection(); seekEdited(t) } return }
    if (d.kind === 'start') void change('Trimming', { op: 'trim', startMs: t, endMs: total(segs()) })
    else if (d.kind === 'end') void change('Trimming', { op: 'trim', startMs: 0, endMs: t })
  })
  zoom.addEventListener('input', () => { inner.style.width = `${Number(zoom.value) * 100}%`; drawWave() })
  split.addEventListener('click', () => void change('Splitting', { op: 'split', atMs: editedNow() }))
  del.addEventListener('click', () => { if (sel) void change('Deleting', { op: 'delete', startMs: Math.min(...sel), endMs: Math.max(...sel) }) })
  keep.addEventListener('click', () => { if (sel) void change('Trimming', { op: 'trim', startMs: Math.min(...sel), endMs: Math.max(...sel) }) })
  undo.addEventListener('click', () => {
    const prev = [...info.versions].reverse().find((v) => v.n < info.current)
    if (prev) void busy('Going back', async () => update(await editApi.revert(id, prev.n)))
  })

  // ---- clips: the kept spans and stitched clips, in order ----
  const clipList = h('ol', { class: 'edit-clips', 'data-edit-clips': '' })
  const drawClips = (): void => {
    const all = segs()
    clipList.replaceChildren(...all.map((s, i) => h('li', { class: 'edit-clip', 'data-edit-clip': String(i) },
      h('span', { class: `edit-clip-kind is-${s.source}` }, icon(s.source === 'self' ? 'film' : s.source === 'recording' ? 'link' : 'download', 12)),
      h('span', { class: 'edit-clip-name' }, s.source === 'self' ? `${clockMs(s.startMs)} to ${clockMs(s.endMs)}` : s.source === 'recording' ? s.title ?? s.recordingId : s.name ?? 'Added clip'),
      h('span', { class: 'edit-clip-len' }, clockMs(segLength(s))),
      h('button', { type: 'button', class: 'rv-iconbtn', 'data-edit-clip-move': `${i}:-1`, 'aria-label': 'Move earlier', disabled: i === 0 }, icon('back', 12)),
      h('button', { type: 'button', class: 'rv-iconbtn edit-flip', 'data-edit-clip-move': `${i}:1`, 'aria-label': 'Move later', disabled: i === all.length - 1 }, icon('back', 12)),
      h('button', { type: 'button', class: 'rv-iconbtn', 'data-edit-clip-remove': String(i), 'aria-label': 'Remove this clip', disabled: all.length === 1 }, icon('trash', 12)),
    )))
  }
  clipList.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const mv = t.closest<HTMLElement>('[data-edit-clip-move]')?.dataset['editClipMove']
    const rm = t.closest<HTMLElement>('[data-edit-clip-remove]')?.dataset['editClipRemove']
    if (mv) { const [i, d] = mv.split(':').map(Number); void change('Moving', { op: 'move', index: i!, to: i! + d! }) }
    else if (rm) void change('Removing', { op: 'remove', index: Number(rm) })
  })
  const others = library.filter((r) => r.id !== id)
  const pickRec = h('select', { 'data-edit-add-recording': '', 'aria-label': 'A recording to add' },
    h('option', { value: '' }, others.length ? 'Add a recording...' : 'No other recordings'), ...others.map((r) => h('option', { value: r.id }, r.title))) as HTMLSelectElement
  const pickAt = h('select', { 'data-edit-add-at': '', 'aria-label': 'Where to add it' },
    h('option', { value: 'end' }, 'at the end'), h('option', { value: 'start' }, 'at the start'), h('option', { value: 'playhead' }, 'at the playhead')) as HTMLSelectElement
  const at = (): 'start' | 'end' | number => (pickAt.value === 'playhead' ? editedNow() : (pickAt.value as 'start' | 'end'))
  const addRec = button('Add', 'link', { 'data-edit-add': '' })
  addRec.addEventListener('click', () => { if (pickRec.value) void change('Adding the recording', { op: 'insert', at: at(), recordingId: pickRec.value }) })
  const fileIn = h('input', { type: 'file', accept: 'video/*,audio/*', 'data-edit-add-file': '', class: 'edit-file' }) as HTMLInputElement
  fileIn.addEventListener('change', () => {
    const f = fileIn.files?.[0]
    if (!f) return
    void busy('Importing the file', async () => {
      const up = await editApi.upload(id, 'clip', f)
      update(await editApi.op(id, { op: 'insert', at: at(), file: up.file }))
    })
    fileIn.value = ''
  })
  const clipsPanel = h('section', { class: 'rv-panel edit-section', 'data-edit-clips-panel': '' },
    h('header', { class: 'rv-panel-head' }, icon('film', 14), h('span', { class: 'rv-panel-title' }, 'Clips')),
    clipList,
    h('div', { class: 'edit-add' }, pickRec, pickAt, addRec, h('label', { class: 'rv-btn edit-upload' }, icon('download', 13), 'Add a file', fileIn)))

  // ---- side panels ----
  const words = info.transcript?.words ?? []
  const wordEls = words.map((w, i) => h('span', { class: `edit-word${w.filler ? ' is-filler' : ''}`, 'data-edit-word': String(i), tabindex: '0' }, `${w.text} `))
  let anchor = -1
  let wordSel: [number, number] | null = null
  const wordBox = h('div', { class: 'edit-words', 'data-edit-words': '' }, ...(wordEls.length ? wordEls : [h('p', { class: 'rv-hint' }, 'No transcript yet. When the recording has one, select words here to cut them, and fillers can be found.')]))
  wordBox.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-edit-word]')
    if (!el) return
    const i = Number(el.dataset['editWord'])
    if ((e as MouseEvent).shiftKey && anchor >= 0) wordSel = [Math.min(anchor, i), Math.max(anchor, i)]
    else { anchor = i; wordSel = [i, i]; const t = toEdited(segs(), words[i]!.startMs); if (t !== undefined) seekEdited(t) }
    wordEls.forEach((w, j) => w.classList.toggle('is-selected', wordSel !== null && j >= wordSel[0] && j <= wordSel[1]))
  })
  const wordsDelete = button('Cut selected words', 'scissors', { 'data-edit-words-delete': '' })
  wordsDelete.addEventListener('click', () => {
    if (!wordSel) return say('Select words first (click, then shift-click).')
    const a = words[wordSel[0]]!
    const b = words[wordSel[1]]!
    void change('Cutting words', { op: 'cut-source', ranges: [{ startMs: a.startMs, endMs: b.endMs }], label: `Cut "${words.slice(wordSel[0], wordSel[1] + 1).map((w) => w.text).join(' ').slice(0, 60)}"` })
  })
  const ttsText = h('textarea', { class: 'edit-tts-text', 'data-edit-tts-text': '', rows: '2', maxlength: '500', placeholder: 'What should have been said' }) as HTMLTextAreaElement
  const ttsBtn = button('Replace with speech', 'mic', { 'data-edit-tts': '', disabled: !status?.tts })
  ttsBtn.addEventListener('click', () => {
    let range: { startMs: number; endMs: number } | undefined
    if (wordSel) range = { startMs: words[wordSel[0]]!.startMs, endMs: words[wordSel[1]]!.endMs }
    else if (sel) {
      const a = toSource(segs(), Math.min(...sel))
      const b = toSource(segs(), Math.max(...sel))
      if (a.ms !== undefined && b.ms !== undefined && a.index === b.index) range = { startMs: a.ms, endMs: b.ms }
    }
    if (!range) return say('Select the words (or a range inside one clip) whose speech to replace.')
    if (!ttsText.value.trim()) return say('Type the words to speak.')
    void busy('Speaking', async () => update(await editApi.tts(id, { ...range!, text: ttsText.value })))
  })
  const ttsList = h('ul', { class: 'edit-tts-list', 'data-edit-tts-list': '' })
  ttsList.addEventListener('click', (e) => {
    const rid = (e.target as HTMLElement).closest<HTMLElement>('[data-edit-tts-remove]')?.dataset['editTtsRemove']
    if (rid) void change('Removing', { op: 'remove-tts', id: rid })
  })
  const transcriptPanel = h('div', { class: 'edit-pane' },
    wordBox,
    h('div', { class: 'edit-row' }, wordsDelete),
    h('h3', { class: 'edit-h' }, 'Fix a mistake with text to speech'),
    h('p', { class: 'rv-hint', 'data-edit-tts-engine': status?.tts?.name ?? 'none' }, status?.tts
      ? `Spoken by ${status.tts.name}, a synthetic voice on this computer, not your own voice. Up to 10 spans.`
      : 'The built-in voice is not set up. Set it up in Settings, Voice (Kokoro) to replace speech.'),
    ttsText, h('div', { class: 'edit-row' }, ttsBtn), ttsList)

  // Clean up
  let found: Suggestion[] = []
  const sugBox = h('ul', { class: 'edit-suggestions', 'data-edit-suggestions': '' })
  const drawSuggestions = (): void => {
    sugBox.replaceChildren(...(found.length ? found.map((s, i) => h('li', { class: 'edit-sug' },
      h('label', {}, h('input', { type: 'checkbox', checked: true, 'data-edit-sug': String(i) }), h('span', { class: `rv-badge edit-kind is-${s.kind}` }, s.kind), h('span', {}, s.text)),
      h('span', { class: 'edit-sug-time' }, clockMs(s.startMs)))) : [h('li', { class: 'rv-hint' }, 'Nothing found yet.')]))
  }
  drawSuggestions()
  const findFillers = button('Find fillers', 'chapters', { 'data-edit-find': 'fillers' })
  findFillers.addEventListener('click', () => void busy('Finding fillers', async () => { found = (await editApi.suggestions(id, 'repeats')).suggestions; drawSuggestions() }))
  const findPauses = button('Find pauses', 'wave', { 'data-edit-find': 'silences' })
  findPauses.addEventListener('click', () => void busy('Finding pauses', async () => { found = (await editApi.suggestions(id, 'silences')).suggestions; drawSuggestions() }))
  const applySug = button('Cut checked', 'scissors', { 'data-edit-apply-suggestions': '' })
  applySug.addEventListener('click', () => {
    const pick = found.filter((_, i) => sugBox.querySelector<HTMLInputElement>(`[data-edit-sug="${i}"]`)?.checked)
    if (pick.length === 0) return say('Nothing is checked.')
    void change('Cutting', { op: 'cut-source', ranges: pick.map((p) => ({ startMs: p.startMs, endMs: p.endMs })), label: `Removed ${pick.length} ${pick[0]!.kind === 'silence' ? 'pauses' : 'fillers'}` }).then(() => { found = []; drawSuggestions() })
  })
  const cleanup = button('Clean up', 'save', { class: 'rv-cta', 'data-edit-cleanup': '' })
  cleanup.addEventListener('click', () => void busy('Cleaning up', async () => {
    const r = await editApi.cleanup(id, { noise: noise.value === 'off' ? 'light' : noise.value })
    update(r)
    say(`Removed ${r.removed.length} fillers and pauses, noise reduction ${r.state.noise}.${r.notes.length ? ` ${r.notes.join(' ')}` : ''}`)
  }))
  const cleanPanel = h('div', { class: 'edit-pane' },
    h('p', { class: 'rv-hint' }, 'One action: cut filler words (from the transcript), cut pauses over 1.2 s, and reduce background noise. Every cut can be undone.'),
    h('div', { class: 'edit-row' }, cleanup),
    h('div', { class: 'edit-row' }, findFillers, findPauses, applySug), sugBox)

  // Enhance
  const sel_ = (attr: string, options: [string, string][], value: string): HTMLSelectElement =>
    h('select', { [attr]: '' }, ...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l))) as HTMLSelectElement
  const noise = sel_('data-edit-noise', [['off', 'Off'], ['light', 'Light (FFT)'], ['strong', 'Strong (FFT)'], ['voice', status?.ffmpeg.rnnoiseModel ? 'Voice (RNNoise)' : 'Voice (needs a model)']], info.state.noise)
  noise.addEventListener('change', () => void change('Noise', { op: 'set', noise: noise.value }))
  const caps = h('input', { type: 'checkbox', 'data-edit-captions': '', checked: info.state.captions }) as HTMLInputElement
  caps.addEventListener('change', () => void change('Captions', { op: 'set', captions: caps.checked }))
  const bgKind = sel_('data-edit-bg', [['none', 'None'], ['color', 'Colour'], ['gradient', 'Gradient']], info.state.background.kind)
  const bgColor = h('input', { type: 'color', 'data-edit-bg-color': '', value: info.state.background.color }) as HTMLInputElement
  const bgColor2 = h('input', { type: 'color', 'data-edit-bg-color2': '', value: info.state.background.color2 }) as HTMLInputElement
  const bgPad = h('input', { type: 'range', min: '0', max: '0.2', step: '0.01', 'data-edit-bg-padding': '', value: String(info.state.background.padding) }) as HTMLInputElement
  const setBg = (): void => void change('Background', { op: 'set', background: { kind: bgKind.value, color: bgColor.value, color2: bgColor2.value, padding: Number(bgPad.value) } })
  for (const el of [bgKind, bgColor, bgColor2, bgPad]) el.addEventListener('change', setBg)
  const musicName = h('span', { class: 'edit-music-name', 'data-edit-music-name': '' }, info.state.music?.name ?? (info.state.music ? 'Music' : 'No music'))
  const musicIn = h('input', { type: 'file', accept: 'audio/*', class: 'edit-file', 'data-edit-music-file': '' }) as HTMLInputElement
  musicIn.addEventListener('change', () => {
    const f = musicIn.files?.[0]
    if (f) void busy('Importing the music', async () => { await editApi.upload(id, 'music', f); update(await editApi.get(id)) })
    musicIn.value = ''
  })
  const musicVol = h('input', { type: 'range', min: '0', max: '1', step: '0.05', 'data-edit-music-volume': '', value: String(info.state.music?.volume ?? 0.25) }) as HTMLInputElement
  const musicDuck = h('input', { type: 'checkbox', 'data-edit-music-duck': '', checked: info.state.music?.duck ?? true }) as HTMLInputElement
  const setMusic = (): void => { if (info.state.music) void change('Music', { op: 'set', music: { ...info.state.music, volume: Number(musicVol.value), duck: musicDuck.checked } }) }
  musicVol.addEventListener('change', setMusic)
  musicDuck.addEventListener('change', setMusic)
  const musicOff = button('Remove', 'trash', { 'data-edit-music-remove': '' })
  musicOff.addEventListener('click', () => void change('Music', { op: 'set', music: null }))
  const row = (label: string, ...controls: HTMLElement[]): HTMLElement => h('div', { class: 'edit-field' }, h('span', { class: 'edit-label' }, label), ...controls)
  const enhancePanel = h('div', { class: 'edit-pane' },
    row('Noise reduction', noise),
    row('Burn in captions', caps),
    h('h3', { class: 'edit-h' }, 'Frame'),
    row('Background', bgKind), row('Colours', bgColor, bgColor2), row('Margin', bgPad),
    h('h3', { class: 'edit-h' }, 'Music'),
    row('Track', musicName, h('label', { class: 'rv-btn edit-upload' }, icon('download', 13), 'Choose', musicIn), musicOff),
    row('Volume', musicVol), row('Lower under speech', musicDuck))

  // Thumbnail and GIF
  const has = (f: string): boolean => info.outputs.some((o) => o.file === f)
  let stamp = Date.now()
  const thumb = h('img', { class: 'edit-thumb', 'data-edit-thumb': '', width: '1280', height: '720', alt: 'Thumbnail' }) as HTMLImageElement
  const gif = h('img', { class: 'edit-thumb', 'data-edit-gif': '', width: '854', height: '480', alt: 'GIF preview' }) as HTMLImageElement
  const drawThumbs = (): void => {
    thumb.classList.toggle('is-empty', !has('edit-thumb.png'))
    gif.classList.toggle('is-empty', !has('edit-preview.gif'))
    if (has('edit-thumb.png')) thumb.src = `${media('edit-thumb.png')}&v=${stamp}`
    if (has('edit-preview.gif')) gif.src = `${media('edit-preview.gif')}&v=${stamp}`
  }
  const refreshOutputs = async (): Promise<void> => { info = { ...info, outputs: (await editApi.get(id)).outputs }; stamp = Date.now(); drawThumbs(); drawOutputs() }
  const tAuto = button('Pick one', 'refresh', { 'data-edit-thumb-auto': '' })
  tAuto.addEventListener('click', () => void busy('Choosing a thumbnail', async () => { await editApi.thumbnail(id, { kind: 'auto' }); await refreshOutputs() }))
  const tFrame = button('This frame', 'film', { 'data-edit-thumb-frame': '' })
  tFrame.addEventListener('click', () => void busy('Taking the frame', async () => { await editApi.thumbnail(id, { kind: 'frame', atMs: editedNow() }); await refreshOutputs() }))
  const tFile = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', class: 'edit-file', 'data-edit-thumb-upload': '' }) as HTMLInputElement
  tFile.addEventListener('change', () => {
    const f = tFile.files?.[0]
    if (f) void busy('Setting the thumbnail', async () => { await editApi.customThumbnail(id, f); await refreshOutputs() })
    tFile.value = ''
  })
  const gBtn = button('Make GIF', 'film', { 'data-edit-gif-make': '' })
  gBtn.addEventListener('click', () => void busy('Making the GIF', async () => { await editApi.gif(id); await refreshOutputs() }))
  const thumbPanel = h('div', { class: 'edit-pane' },
    h('div', { class: 'edit-frame' }, thumb),
    h('div', { class: 'edit-row' }, tAuto, tFrame, h('label', { class: 'rv-btn edit-upload' }, icon('download', 13), 'Upload', tFile)),
    h('p', { class: 'rv-hint' }, 'Pick one looks across the edit for a sharp, typical frame.'),
    h('h3', { class: 'edit-h' }, 'GIF preview'),
    h('div', { class: 'edit-frame' }, gif),
    h('div', { class: 'edit-row' }, gBtn, h('a', { class: 'rv-btn', 'data-edit-gif-download': '', href: media('edit-preview.gif'), download: `${id}-preview.gif` }, icon('download', 13), 'Download')))

  // Versions
  const versionList = h('ol', { class: 'edit-versions', 'data-edit-versions': '' })
  const drawVersions = (): void => {
    versionList.replaceChildren(...[...info.versions].reverse().map((v) => h('li', { class: `edit-version${v.n === info.current ? ' is-current' : ''}`, 'data-edit-version': String(v.n) },
      h('span', { class: 'rv-badge' }, `v${v.n}`),
      h('span', { class: 'edit-version-label' }, v.label),
      h('span', { class: 'edit-clip-len' }, length(v.editedMs)),
      v.n === info.current ? h('span', { class: 'edit-now' }, 'now') : h('button', { type: 'button', 'data-edit-restore': String(v.n) }, 'Restore'))))
  }
  versionList.addEventListener('click', (e) => {
    const n = (e.target as HTMLElement).closest<HTMLElement>('[data-edit-restore]')?.dataset['editRestore']
    if (n) void busy('Restoring', async () => update(await editApi.revert(id, Number(n))))
  })
  const revert = button('Revert to original', 'refresh', { 'data-edit-revert': '' })
  revert.addEventListener('click', () => void busy('Reverting', async () => update(await editApi.revert(id))))
  const versionsPanel = h('div', { class: 'edit-pane' },
    h('p', { class: 'rv-hint' }, 'Every edit is saved as a version. Restoring one, or reverting, adds a new version, so nothing is lost. The recorded files never change.'),
    h('div', { class: 'edit-row' }, revert), versionList)

  // Export
  const fmt = sel_('data-edit-format', [['mp4', 'MP4 video'], ['webm', 'WebM video'], ['gif', 'GIF'], ['m4a', 'Audio (M4A)'], ['wav', 'Audio (WAV)']], 'mp4')
  const res = sel_('data-edit-height', [['1080', '1080p'], ['720', '720p'], ['480', '480p'], ['360', '360p']], '720')
  const exCaps = h('input', { type: 'checkbox', 'data-edit-export-captions': '', checked: info.state.captions }) as HTMLInputElement
  // Off unless chosen: a download keeps the original sound (Loom's noise filter is a player setting only).
  const exNoise = h('input', { type: 'checkbox', 'data-edit-export-noise': '' }) as HTMLInputElement
  const progress = h('progress', { class: 'edit-progress', 'data-edit-progress': '', max: '100', value: '0' }) as HTMLProgressElement
  const exState = h('span', { class: 'edit-export-state', 'data-edit-export-state': '' }, 'Not exported yet')
  const download = h('a', { class: 'rv-btn edit-download', 'data-edit-download': '', 'aria-disabled': 'true', href: '#' }, icon('download', 13), 'Download') as HTMLAnchorElement
  const outputsList = h('ul', { class: 'edit-outputs', 'data-edit-outputs': '' })
  const drawOutputs = (): void => {
    const files = info.outputs.filter((o) => /^edit-v\d/.test(o.file))
    outputsList.replaceChildren(...(files.length ? files.map((o) => h('li', {}, h('a', { href: media(o.file), download: `${id}-${o.file}` }, o.file), h('span', { class: 'edit-clip-len' }, `${Math.max(1, Math.round(o.bytes / 1024))} KB`))) : [h('li', { class: 'rv-hint' }, 'No exports yet.')]))
  }
  const exBtn = button('Export', 'download', { class: 'rv-cta', 'data-edit-export': '', disabled: !status?.ffmpeg.found })
  const runExport = async (format: string): Promise<string | undefined> => {
    exBtn.disabled = true
    try {
      const job = await editApi.export(id, { format, height: Number(res.value), captions: exCaps.checked, noiseFilter: exNoise.checked })
      const done = await followJob(job, (j) => { progress.value = j.percent; exState.textContent = j.state === 'running' ? `Rendering ${j.percent}%` : j.state })
      if (done.state !== 'done' || !done.file) throw new Error(done.error ?? 'The export failed.')
      exState.textContent = `Done: ${done.file}${done.notes.length ? `. ${done.notes.join(' ')}` : ''}`
      download.href = media(done.file)
      download.setAttribute('download', `${id}-${done.file}`)
      download.setAttribute('aria-disabled', 'false')
      await refreshOutputs()
      return done.file
    } finally {
      exBtn.disabled = !status?.ffmpeg.found
    }
  }
  exBtn.addEventListener('click', () => void busy('Exporting', () => runExport(fmt.value)))
  const sendBtn = (to: 'formencoder' | 'formwav', label: string): HTMLButtonElement => {
    const b = button(label, 'external', { 'data-edit-send': to })
    b.addEventListener('click', () => void busy(`Sending to ${label.replace('Send to ', '').replace('Open in ', '')}`, async () => { const r = await editApi.send(id, to); say(`${label}: ${r.file}. ${r.text}`.slice(0, 400)) }))
    return b
  }
  const formcut = button('Open in FormCut', 'scissors', { 'data-edit-send': 'formcut' })
  formcut.addEventListener('click', () => void busy('Opening in FormCut', async () => { const r = await api.formcut(id); say(`In FormCut: project ${r.projectId}, ${r.clips} tracks.`) }))
  const exportPanel = h('div', { class: 'edit-pane', 'data-edit-export-panel': '' },
    row('Format', fmt), row('Resolution', res), row('Burn in captions', exCaps), row('Apply noise filter', exNoise),
    h('p', { class: 'rv-hint' }, 'Apply noise filter writes a separate file (named with -clean) with the room noise taken out; without it an export keeps the original sound. The export uses the frame, music and noise settings from Enhance, and composes a studio take\'s screen and camera bubble into one picture.'),
    h('div', { class: 'edit-row' }, exBtn, download), progress, exState,
    h('h3', { class: 'edit-h' }, 'Exports'), outputsList,
    h('h3', { class: 'edit-h' }, 'Send to'),
    h('div', { class: 'edit-row edit-wrap' }, formcut, sendBtn('formencoder', 'Send to FormEncoder'), sendBtn('formwav', 'Open in FormWav')))

  const panes: [string, string, HTMLElement][] = [
    ['transcript', 'Transcript', transcriptPanel], ['cleanup', 'Clean up', cleanPanel], ['enhance', 'Enhance', enhancePanel],
    ['thumbnail', 'Thumbnail', thumbPanel], ['versions', 'Versions', versionsPanel], ['export', 'Export', exportPanel],
  ]
  const tabButtons = panes.map(([pid, title], i) => h('button', { type: 'button', role: 'tab', class: 'rv-side-tab', 'data-edit-tab': pid, 'aria-selected': String(i === 0) }, title))
  const pages = panes.map(([pid, , body], i) => h('div', { class: 'edit-page', 'data-edit-panel': pid, hidden: i !== 0 }, body))
  const tabs = h('div', { class: 'rv-panel-head rv-side-tabs edit-tabs', role: 'tablist' }, ...tabButtons)
  tabs.addEventListener('click', (e) => {
    const want = (e.target as HTMLElement).closest<HTMLElement>('[data-edit-tab]')?.dataset['editTab']
    if (!want) return
    tabButtons.forEach((b) => b.setAttribute('aria-selected', String(b.dataset['editTab'] === want)))
    pages.forEach((p) => { p.hidden = p.dataset['editPanel'] !== want })
  })

  // ---- the view ----
  const version = h('span', { class: 'rv-badge edit-version-badge', 'data-edit-current': String(info.current) }, `v${info.current}`)
  const lengthEl = h('span', { class: 'edit-length', 'data-edit-length': '' }, `${length(info.editedMs)} of ${length(info.durationMs)}`)
  const root = h('section', { class: 'rv rv-edit', 'data-view': 'edit', 'data-edit-root': id },
    h('header', { class: 'rv-viewhead edit-head' },
      h('div', { class: 'edit-title' },
        h('a', { class: 'edit-back', href: `#/f/${encodeURIComponent(id)}`, 'data-edit-back': '' }, icon('back', 12), 'Player'),
        h('h1', {}, rec.title),
        h('div', { class: 'edit-meta' }, version, lengthEl, ffmpegLine)),
      h('div', { class: 'rv-actions' }, modeHint())),
    note,
    h('div', { class: 'edit-grid' },
      h('div', { class: 'edit-main' }, stage, transport, scroller, clipsPanel),
      h('aside', { class: 'rv-panel edit-side', 'data-edit-side': '' }, tabs, ...pages)))

  function modeHint(): HTMLElement {
    return h('span', { class: 'edit-hint' }, 'Drag on the timeline to select, drag the ends to trim.')
  }

  function update(next: EditInfo): void {
    info = next
    index = -1
    version.textContent = `v${info.current}`
    version.dataset['editCurrent'] = String(info.current)
    lengthEl.textContent = `${length(info.editedMs)} of ${length(info.durationMs)}`
    sel = null
    drawSelection()
    drawBlocks()
    drawClips()
    drawVersions()
    drawThumbs()
    drawOutputs()
    wordEls.forEach((w, i) => w.classList.toggle('is-cut', !kept(segs(), words[i]!.startMs, words[i]!.endMs)))
    ttsList.replaceChildren(...info.state.tts.map((t) => h('li', { class: 'edit-sug' }, h('span', {}, `${clockMs(t.startMs)} "${t.text}" (${t.engine})`),
      h('button', { type: 'button', class: 'rv-iconbtn', 'data-edit-tts-remove': t.id, 'aria-label': 'Remove this replacement' }, icon('trash', 12)))))
    musicName.textContent = info.state.music?.name ?? (info.state.music ? 'Music' : 'No music')
    noise.value = info.state.noise
    caps.checked = info.state.captions
    bgKind.value = info.state.background.kind
    drawTime()
  }
  async function change(what: string, op: Record<string, unknown>): Promise<void> {
    await busy(what, async () => update(await editApi.op(id, op)))
  }

  update(info)
  playheadAt(0)
  // The waveform and filmstrip take FFmpeg a moment; they fill boxes that already have their size.
  if (status?.ffmpeg.found) {
    void editApi.peaks(id).then((r) => { peaks = r.peaks; drawWave() }, () => undefined)
    void editApi.filmstrip(id).then((r) => { strip = `${media(r.file)}&v=${Date.now()}`; drawBlocks() }, () => undefined)
  }
  requestAnimationFrame(() => drawWave())
  return root
}

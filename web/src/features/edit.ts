/**
 * The edit feature's client side: the editor route (#/edit/<id>), the player's Edit and Download MP4 actions, the
 * player layer that plays the edited version (cut spans skipped, an Original/Edited switch), Duplicate and Edit on
 * library cards and the player's More menu, and an Editing section in Settings saying what this computer has.
 */
import { h } from '../dom.js'
import { button, icon, relabel } from '../view-kit.js'
import { playerActions, playerLayers, recordingActions, settingsSections, viewRoutes } from './registry.js'
import { editApi, follow as followJob, type EditInfo } from '../edit-api.js'
import { follow } from '../edit-logic.js'
import { editView } from '../edit-editor.js'
import { libraryApi } from '../library-model.js'

viewRoutes.add({
  id: 'edit',
  pattern: /^\/edit\/([a-z0-9][a-z0-9-]{0,80})$/,
  title: 'Edit',
  view: (m) => editView(m[1]!),
})

playerActions.add({
  id: 'edit',
  order: 20,
  render: (ctx) => h('a', { class: 'rv-btn', href: `#/edit/${encodeURIComponent(ctx.rec.id)}`, 'data-player-edit': '' }, icon('editor', 14), 'Edit'),
})

// Download MP4 (R3-28): the current version's MP4, exported first when there is none yet. The label changes in place.
playerActions.add({
  id: 'edit-download',
  order: 21,
  render: (ctx) => {
    const b = button('Download MP4', 'download', { class: 'edit-dl', 'data-player-download': '' })
    b.addEventListener('click', async () => {
      b.disabled = true
      try {
        const info = await editApi.get(ctx.rec.id)
        let file = info.outputs.map((o) => o.file).filter((f) => f.startsWith(`edit-v${info.current}-`) && f.endsWith('.mp4')).pop()
        if (!file) {
          const job = await followJob(await editApi.export(ctx.rec.id, { format: 'mp4', height: 720 }), (j) => relabel(b, `Rendering ${j.percent}%`))
          if (job.state !== 'done' || !job.file) throw new Error(job.error ?? 'The export failed.')
          file = job.file
        }
        const a = h('a', { href: ctx.src(file), download: `${ctx.rec.id}.mp4` })
        a.click()
        relabel(b, 'Download MP4')
      } catch (error) {
        relabel(b, 'Download failed')
        b.title = (error as Error).message
      }
      b.disabled = false
    })
    return b
  },
})

// The edited version in the player: a switch over the picture; while Edited, cut spans are skipped as they play.
playerLayers.add({
  id: 'edit-playback',
  order: 5,
  place: 'stage',
  render: (ctx) => {
    const chip = h('button', { type: 'button', class: 'edit-toggle', 'data-edit-toggle': 'edited', 'aria-pressed': 'true', title: 'Play the edit, or the recording as recorded' }, 'Edited')
    chip.classList.add('is-off')
    let info: EditInfo | undefined
    let on = true
    let index = -1
    chip.addEventListener('click', () => {
      on = !on
      chip.dataset['editToggle'] = on ? 'edited' : 'original'
      chip.setAttribute('aria-pressed', String(on))
      chip.textContent = on ? 'Edited' : 'Original'
    })
    const media = ctx.stage.querySelector<HTMLMediaElement>('video, audio')
    const tick = (): void => {
      if (ctx.signal.aborted || !media || media.paused) return
      if (on && info && !info.original) {
        const r = follow(info.state.segments, index, ctx.now())
        index = r.index
        if (r.end) ctx.pause()
        else if (r.seekTo !== undefined) ctx.seek(r.seekTo)
      }
      requestAnimationFrame(tick)
    }
    media?.addEventListener('play', tick)
    media?.addEventListener('seeked', () => { index = -1 })
    void editApi.get(ctx.rec.id).then((got) => {
      info = got
      chip.classList.toggle('is-off', got.original)
      chip.title = got.original ? '' : `Version ${got.current}: ${Math.round(got.editedMs / 1000)} s of ${Math.round(got.durationMs / 1000)} s`
    }, () => undefined)
    return chip
  },
})

recordingActions.add({ id: 'edit', label: 'Edit', order: 20, run: (rec) => { location.hash = `#/edit/${encodeURIComponent(rec.id)}` } })
// The one Duplicate (R4-16): edit's copy (media, transcript and the edit; not views or comments). libraryApi.duplicate
// calls POST /api/edit/:id/duplicate and gives the copy the original's folder and tags; library cards call it too.
recordingActions.add({
  id: 'duplicate',
  label: 'Duplicate',
  order: 21,
  run: async (rec) => {
    try {
      const copy = await libraryApi.duplicate(rec.id)
      location.hash = `#/f/${encodeURIComponent(copy.id)}`
    } catch (error) {
      alert((error as Error).message)
    }
  },
})

settingsSections.add({
  id: 'edit',
  title: 'Editing',
  order: 40,
  icon: () => icon('scissors', 14),
  render: () => {
    const ff = h('dd', { 'data-edit-setting': 'ffmpeg' }, 'Checking...')
    const tts = h('dd', { 'data-edit-setting': 'tts' }, 'Checking...')
    const rn = h('dd', { 'data-edit-setting': 'rnnoise' }, 'Checking...')
    void editApi.status().then((s) => {
      ff.textContent = s.ffmpeg.found ? `${s.ffmpeg.path} (${s.ffmpeg.version ?? 'found'})${s.ffmpeg.subtitles ? '' : ', without the subtitles filter: captions cannot be burnt in'}` : `Not found (${s.ffmpeg.path}). Install FFmpeg or set FORMREC_FFMPEG.`
      tts.textContent = s.tts ? `${s.tts.name}: a synthetic voice, used to replace a mistake's speech` : 'None found. Install flite or espeak-ng, or set FORMREC_TTS.'
      rn.textContent = s.ffmpeg.rnnoiseModel ?? 'None (FORMREC_RNNOISE_MODEL). Voice noise reduction uses strong FFT reduction instead.'
    }, () => { ff.textContent = 'Unknown' })
    return h('div', { class: 'edit-settings', 'data-edit-settings': '' },
      h('p', { class: 'rv-hint' }, 'Editing never changes a recorded file: edits are versions in edit.json, and exports are new files beside the recording.'),
      h('dl', { class: 'edit-dl-list' }, h('dt', {}, 'FFmpeg'), ff, h('dt', {}, 'Text to speech'), tts, h('dt', {}, 'Voice noise model'), rn))
  },
})

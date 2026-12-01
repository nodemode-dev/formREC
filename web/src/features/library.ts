/**
 * The library feature's client side. It registers, before the first view is drawn:
 * - routes: #/library/<tab> (videos, history, archive, trash) opening the library at that tab, and #/playlist/<id>;
 * - a player layer that draws nothing and counts a view in the history when a recording opens (not in demos);
 * - a recording action for the player's More menu: Move to Trash (Duplicate is the edit feature's; library cards
 *   have their own menu, whose Duplicate and Rename call edit's duplicate and the one rename);
 * - a Settings section: how long the Trash keeps recordings, and the folders watched for new videos;
 * - commands: open the Trash, the History, and upload videos (the desktop menu runs them by id).
 */
import { h } from '../dom.js'
import { libraryView } from '../library.js'
import { libraryApi, type LibrarySettings } from '../library-model.js'
import { playlistView } from '../library-playlist.js'
import { libIcon } from '../library-icons.js'
import { commands, playerLayers, recordingActions, settingsSections, viewRoutes } from './registry.js'

viewRoutes.add({
  id: 'library-tab',
  pattern: /^\/library\/(videos|history|archive|trash)$/,
  title: 'Library',
  view: (m) => libraryView({ tab: m[1] as 'videos' | 'history' | 'archive' | 'trash' }),
})
viewRoutes.add({ id: 'library-playlist', pattern: /^\/playlist\/([a-z0-9][a-z0-9-]{0,40})$/, title: 'Playlist', view: (m) => playlistView(m[1]!) })

playerLayers.add({
  id: 'library-history',
  order: 1000,
  place: 'below',
  render(ctx) {
    if (!ctx.demo) void libraryApi.post(`history/${encodeURIComponent(ctx.rec.id)}`).catch(() => undefined)
    return null
  },
})

// Duplicate is the edit feature's (one Duplicate in the More menu, R4-16); library cards call the same route.
recordingActions.add({
  id: 'library-trash',
  label: 'Move to Trash',
  order: 900,
  async run(rec) {
    await libraryApi.post('trash', { ids: [rec.id] })
    location.hash = '#/library/trash'
  },
})

settingsSections.add({
  id: 'library-trash',
  title: 'Trash and imports',
  order: 400,
  icon: () => libIcon('archive', 18),
  render() {
    const days = h('input', { type: 'number', min: '0', max: '3650', class: 'lib-input lib-days', 'data-library-setting': 'trashDays', 'aria-label': 'Days in the Trash' }) as HTMLInputElement
    const folders = h('textarea', { rows: '3', class: 'lib-input', 'data-library-setting': 'watchFolders', placeholder: '~/Documents/Zoom', 'aria-label': 'Watched folders' }) as HTMLTextAreaElement
    const note = h('span', { class: 'settings-value', 'data-library-setting-note': '' }, '')
    const save = h('button', { type: 'button', class: 'btn', 'data-library-setting-save': '' }, 'Save')
    let current: LibrarySettings = { trashDays: 30, watchFolders: [] }
    void libraryApi.overview().then((ov) => {
      current = ov.settings
      days.value = String(current.trashDays)
      folders.value = current.watchFolders.join('\n')
      note.textContent = ov.tools.ffmpeg ? 'FFmpeg found: every import type plays.' : 'FFmpeg not found: WMV and AVI need it; MP4, MOV and WebM still import.'
    }, () => undefined)
    save.addEventListener('click', () => {
      const next = { trashDays: Math.max(0, Math.min(3650, Math.round(Number(days.value) || 0))), watchFolders: folders.value.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 20) }
      void libraryApi.put<LibrarySettings>('settings', next).then((s) => { current = s; note.textContent = 'Saved.' }, (e: Error) => { note.textContent = e.message })
    })
    return h('div', { class: 'settings-group lib-settings', 'data-library-settings': '' },
      h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Empty the Trash after'), h('span', {}, 'Days a recording stays in the Trash before it is deleted for good. 0 keeps it until you empty the Trash.')), days),
      h('div', { class: 'settings-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'Watched folders'), h('span', {}, 'One folder per line, for example a Zoom recordings folder. New videos in them are imported when FormREC starts and every hour.')), folders),
      h('div', { class: 'settings-row' }, note, save))
  },
})

commands.add({ id: 'library-trash', label: 'Open the Trash', run: () => { location.hash = '#/library/trash' } })
commands.add({ id: 'library-history', label: 'Open the history', run: () => { location.hash = '#/library/history' } })
commands.add({
  id: 'library-upload',
  label: 'Upload videos',
  run: () => {
    const go = (): void => document.querySelector<HTMLElement>('[data-view="library"] [data-library-file]')?.click()
    if (document.querySelector('[data-view="library"]')) go()
    else location.hash = '#/library'
  },
})

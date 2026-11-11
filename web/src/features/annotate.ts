/**
 * The annotate feature's client side (src/features/annotate/index.ts is the server): it registers, at module load,
 * - a studio plugin: the drawing toolbar and canvas over the stage while recording (../annotate-studio.ts);
 * - a player layer over the picture that draws the track in step with playback, with blur areas and smooth zoom;
 * - a player action, Annotate, and the editor's route #/annotate/<id> (../annotate-editor.ts);
 * - commands for the drawing shortcuts.
 */
import { h } from '../dom.js'
import { annotateApi } from '../annotate-api.js'
import { applyZoom, blurBoxes, paint, pictureRect } from '../annotate-draw.js'
import { FULL, viewAt, type Item } from '../annotate-math.js'
import { onExtra, withExtras } from '../annotate-preview.js'
import { editorView } from '../annotate-editor.js'
import { glyphFor, overlayFor, studioCommand, studioOverlay } from '../annotate-studio.js'
import { commands, playerActions, playerLayers, studioPlugins, viewRoutes, type PlayerContext } from './registry.js'

/** The layer over the player's picture: a canvas the size of the box and the blur areas, drawn at the timeline's ms. */
export function playerLayer(ctx: PlayerContext): HTMLElement {
  const canvas = h('canvas', { class: 'annotate-canvas', 'data-annotate-canvas': 'player' }) as HTMLCanvasElement
  const blurHost = h('div', { class: 'annotate-blurs' })
  const root = h('div', { class: 'annotate-layer', 'data-annotate-layer': '', 'data-items': '0' }, blurHost, canvas)
  ctx.stage.setAttribute('data-annotate-host', '')
  let items: Item[] = []
  let zoomed = false
  const placeBlur = blurBoxes(blurHost)
  const draw = (): void => {
    const w = root.clientWidth, hh = root.clientHeight
    if (w === 0 || hh === 0) return
    const dpr = window.devicePixelRatio || 1
    if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr)
    if (canvas.height !== Math.round(hh * dpr)) canvas.height = Math.round(hh * dpr)
    const g = canvas.getContext('2d')
    if (!g) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, hh)
    const shown = withExtras(ctx.rec.id, items)
    if (shown.length === 0) {
      // A preview that ended leaves the picture whole again.
      if (zoomed) { applyZoom(ctx.video, { x: 0, y: 0, w, h: hh }, pictureRect(w, hh, ctx.video), FULL); zoomed = false }
      return
    }
    zoomed = true
    const ms = ctx.now()
    const pic = pictureRect(w, hh, ctx.video)
    const view = viewAt(shown, ms)
    applyZoom(ctx.video, { x: 0, y: 0, w, h: hh }, pic, view)
    paint(g, shown, ms, pic, view)
    placeBlur(shown, ms, pic, view)
  }
  // Smooth while playing (every frame), and once after a seek or a pause.
  let raf = 0
  const loop = (): void => {
    draw()
    raf = ctx.video && !ctx.video.paused ? requestAnimationFrame(loop) : 0
  }
  const kick = (): void => { if (!raf) raf = requestAnimationFrame(loop) }
  ctx.video?.addEventListener('play', kick, { signal: ctx.signal })
  ctx.video?.addEventListener('seeked', kick, { signal: ctx.signal })
  ctx.video?.addEventListener('loadedmetadata', kick, { signal: ctx.signal })
  ctx.onTime(() => kick())
  onExtra((id) => { if (id === ctx.rec.id) kick() }, ctx.signal)
  const resize = new ResizeObserver(kick)
  resize.observe(root)
  ctx.signal.addEventListener('abort', () => { cancelAnimationFrame(raf); resize.disconnect() })
  void annotateApi.get(ctx.rec.id).then((track) => {
    items = track.items
    root.dataset['items'] = String(items.length)
    kick()
  }, () => undefined)
  return root
}

playerLayers.add({
  id: 'annotate',
  order: 20,
  place: 'stage',
  render: (ctx) => (ctx.video ? playerLayer(ctx) : null),
})

playerActions.add({
  id: 'annotate',
  order: 30,
  render: (ctx) => h('a', { class: 'rv-btn', href: `#/annotate/${encodeURIComponent(ctx.rec.id)}`, 'data-player-annotate': '', title: 'Add text, arrows, boxes, blur and zoom' },
    glyphFor('pen'), h('span', { class: 'rv-label' }, 'Annotate')),
})

viewRoutes.add({
  id: 'annotate',
  pattern: /^\/annotate\/([a-z0-9-]+)$/,
  title: 'Annotate',
  view: (m) => editorView(m[1]!),
})

studioPlugins.add({
  id: 'annotate',
  order: 20,
  stage: (ctx, stage) => (ctx.mode === 'audio' ? null : studioOverlay(ctx, stage)),
  screen: (stream, ctx) => {
    const settings = stream.getVideoTracks()[0]?.getSettings() as (MediaTrackSettings & { displaySurface?: string }) | undefined
    overlayFor(ctx)?.surface(settings?.displaySurface)
    return stream
  },
  onState: (state, ctx, savedId) => overlayFor(ctx)?.state(state, savedId),
})

for (const c of [
  { id: 'annotate.pen', label: 'Draw: pen', shortcut: 'mod+shift+d', run: () => studioCommand((l) => l.setTool('pen')) },
  { id: 'annotate.highlighter', label: 'Draw: highlighter', shortcut: 'mod+shift+h', run: () => studioCommand((l) => l.setTool('highlighter')) },
  // No shortcut where the browser's own would be taken (reload, bookmarks, select all): these run from menus by id.
  { id: 'annotate.arrow', label: 'Draw: arrow', run: () => studioCommand((l) => l.setTool('arrow')) },
  { id: 'annotate.box', label: 'Draw: box', run: () => studioCommand((l) => l.setTool('box')) },
  { id: 'annotate.blur', label: 'Blur an area', run: () => studioCommand((l) => l.setTool('blur')) },
  { id: 'annotate.confetti', label: 'Confetti', shortcut: 'mod+shift+e', run: () => studioCommand((l) => l.confetti()) },
  { id: 'annotate.clear', label: 'Clear the drawings', shortcut: 'mod+shift+x', run: () => studioCommand((l) => l.clear()) },
  { id: 'annotate.fade', label: 'Fade drawings on or off', run: () => studioCommand((l) => l.toggleFade()) },
  { id: 'annotate.stop', label: 'Stop drawing', run: () => studioCommand((l) => l.setTool('none')) },
]) commands.add(c)

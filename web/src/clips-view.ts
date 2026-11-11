/**
 * #/clips/<id>: the short clips of one recording. A row of controls (shapes, how many, captions, Make clips), one status
 * line, and the list of clips made, each row a fixed height with its shape, title, span of the source, length, a link
 * to open it and a delete button. The view waits for the list before it is drawn, so it appears whole; making clips,
 * the progress and deleting then change text, attributes and rows in place inside boxes whose sizes never change.
 */
import { api, type Recording } from './api.js'
import { h } from './dom.js'
import { button, icon, length, relabel } from './view-kit.js'
import { clipsApi, SHAPES, type ClipRow, type Shape } from './clips-api.js'

const span = (ms: number): string => length(ms)

function setText(el: Element | null, text: string): void {
  if (el && el.textContent !== text) el.textContent = text
}

function clipRow(c: ClipRow, onDelete: (c: ClipRow, b: HTMLButtonElement) => void): HTMLElement {
  const del = button('', 'trash', { class: 'rv-btn clips-del', 'data-clips-delete': c.id, 'aria-label': `Delete ${c.title}`, title: 'Delete this clip' })
  del.addEventListener('click', () => onDelete(c, del))
  return h('li', { class: 'clips-row', 'data-clip': c.id, 'data-shape': c.shape },
    h('span', { class: 'clips-shape', 'data-clip-shape': '' }, c.shape),
    h('span', { class: 'clips-title', 'data-clip-title': '', title: c.title }, c.title),
    h('span', { class: 'clips-span', 'data-clip-span': '' }, `${span(c.startMs)} - ${span(c.endMs)}`),
    h('span', { class: 'clips-len', 'data-clip-length': '' }, span(c.durationMs)),
    h('a', { class: 'rv-btn clips-open', href: `#/f/${c.id}`, 'data-clip-open': c.id }, icon('play', 14), h('span', { class: 'rv-label' }, 'Open')),
    del)
}

export async function clipsView(id: string): Promise<HTMLElement> {
  const [rec, first] = await Promise.all([api.get(id) as Promise<Recording>, clipsApi.list(id)])
  const shapes = new Set<Shape>(['9:16'])
  const rows = new Map<string, HTMLElement>()
  let busy = false

  const status = h('p', { class: 'clips-status', 'data-clips-status': '', role: 'status', 'aria-live': 'polite' })
  const say = (text: string, tone = ''): void => {
    setText(status, text)
    if (status.dataset['tone'] !== tone) status.dataset['tone'] = tone
  }
  const empty = h('p', { class: 'clips-empty', 'data-clips-empty': '' }, 'No clips yet. Choose the shapes and press Make clips.')
  const list = h('ul', { class: 'clips-list', 'data-clips-list': '' })

  const onDelete = (c: ClipRow, b: HTMLButtonElement): void => {
    b.disabled = true
    void clipsApi.remove(id, c.id).then(() => {
      // The row keeps its place and is emptied, so the rows under it do not move; a later visit draws the list without it.
      const row = rows.get(c.id)
      if (row) {
        row.dataset['deleted'] = ''
        setText(row.querySelector('[data-clip-title]'), 'Deleted')
      }
      sync()
      say('Clip deleted.')
    }, (e: Error) => { b.disabled = false; say(e.message, 'bad') })
  }
  const sync = (): void => { empty.hidden = [...rows.values()].some((r) => !('deleted' in r.dataset)) }
  const show = (clips: readonly ClipRow[]): void => {
    for (const c of clips) {
      if (rows.has(c.id)) continue
      const r = clipRow(c, onDelete)
      rows.set(c.id, r)
      list.append(r)
    }
    sync()
  }
  show(first.clips)

  const shapeButtons = SHAPES.map((s) => {
    const b = h('button', { type: 'button', class: 'rv-seg-item', 'data-clips-shape': s, 'aria-pressed': String(shapes.has(s)) }, s)
    b.addEventListener('click', () => {
      if (busy) return
      if (shapes.has(s) && shapes.size > 1) shapes.delete(s)
      else shapes.add(s)
      for (const x of shapeButtons) x.setAttribute('aria-pressed', String(shapes.has(x.dataset['clipsShape'] as Shape)))
    })
    return b
  })
  const count = h('select', { class: 'clips-count', 'data-clips-count': '', 'aria-label': 'How many highlights' },
    ...[1, 2, 3, 4, 5, 6, 8].map((n) => h('option', { value: String(n), ...(n === 3 ? { selected: true } : {}) }, `${n} ${n === 1 ? 'highlight' : 'highlights'}`))) as HTMLSelectElement
  const captions = h('input', { type: 'checkbox', class: 'rv-switch-input', 'data-clips-captions': '', checked: true }) as HTMLInputElement
  const make = button('Make clips', 'scissors', { class: 'rv-btn rv-btn-primary', 'data-clips-make': '' })

  let poll: number | undefined
  const stop = (): void => { if (poll !== undefined) { clearInterval(poll); poll = undefined } }
  const watch = (): void => {
    stop()
    poll = window.setInterval(() => {
      if (!make.isConnected) { stop(); return }
      void clipsApi.list(id).then((l) => {
        show(l.clips)
        if (l.running) say(`Making clips: ${l.running.done} of ${l.running.total} done.`)
      }, () => undefined)
    }, 2000)
  }

  make.addEventListener('click', () => {
    if (busy) return
    busy = true
    make.disabled = true
    relabel(make, 'Making...')
    say('Picking highlights and making the clips. A minute of clip takes a few seconds to render.')
    watch()
    void clipsApi.make(id, { count: Number(count.value), shapes: SHAPES.filter((s) => shapes.has(s)), captions: captions.checked }).then((out) => {
      show(out.clips)
      const how = out.picked.method === 'anthropic' ? 'chosen by the AI provider' : 'chosen by the heuristic'
      say(`Made ${out.clips.length} ${out.clips.length === 1 ? 'clip' : 'clips'}, ${how}. ${out.notes[0] ?? ''}`.trim(), 'ok')
    }, (e: Error) => say(e.message, 'bad')).finally(() => {
      stop()
      busy = false
      make.disabled = false
      relabel(make, 'Make clips')
    })
  })

  return h('section', { class: 'rv clips-view', 'data-view': 'clips', 'data-clips-source': id },
    h('header', { class: 'clips-head' },
      h('a', { class: 'rv-btn rv-ghost', href: `#/f/${id}`, 'data-clips-back': '' }, icon('back', 14), h('span', { class: 'rv-label' }, 'Recording')),
      h('h2', { class: 'clips-name', 'data-clips-name': '' }, `Clips of ${rec.title}`)),
    h('p', { class: 'clips-note' }, 'Highlights of 15 to 60 seconds, cut at the end of a sentence, with captions burnt in. Each clip is a recording of its own; this recording is not changed.'),
    h('div', { class: 'clips-tools' },
      h('div', { class: 'rv-seg clips-shapes', role: 'group', 'aria-label': 'Shapes' }, ...shapeButtons),
      count,
      h('label', { class: 'clips-captions' }, h('span', { class: 'rv-switch' }, captions, h('span', { class: 'rv-switch-track', 'aria-hidden': 'true' }, h('span', { class: 'rv-switch-knob' }))), h('span', {}, 'Captions')),
      make),
    status,
    h('div', { class: 'clips-box' }, list, empty))
}

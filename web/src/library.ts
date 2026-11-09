import { api } from './api.js'
import { clock, h } from './dom.js'

export async function libraryView(): Promise<HTMLElement> {
  const recordings = await api.list()
  const cards = recordings.map((f) =>
    h('a', { class: 'card', href: `#/f/${f.id}` },
      h('strong', {}, f.title),
      h('div', { class: 'muted' }, `${new Date(f.createdAt).toLocaleString()} . ${clock(f.durationMs)} . ${f.chapters.length} chapters`),
      h('span', { class: 'tag' }, f.source === 'agent' ? 'made by an agent' : 'recorded'),
    ),
  )
  return h('section', {},
    h('h1', {}, 'Library'),
    cards.length > 0
      ? h('div', { class: 'cards' }, ...cards)
      : h('p', { class: 'muted' }, 'No recordings yet. Record one, or ask an agent to make one with the recording MCP server.'),
  )
}

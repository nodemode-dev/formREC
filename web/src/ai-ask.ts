/**
 * #/ask, "Ask your recordings": a question across the library (searched by words and by meaning, optionally narrowed by
 * person, tag and dates), answered with citations to moments. In the answer each citation is a chip, "Title, m:ss", that
 * opens the player at that time; the moments list below has the same links. The answer box and the list have fixed heights
 * from the first frame; answers fill them in place.
 */
import { h } from './dom.js'
import { ai, aiIcon, askSeek, clock, copyButton, PROVIDER_LABEL, type Answer, type Citation, type MomentFilters } from './ai-client.js'

/** The answer's text with each [n] that names a citation drawn as a chip that opens the player at that moment. */
export function answerNodes(text: string, citations: readonly Citation[]): (Node | string)[] {
  const out: (Node | string)[] = []
  let last = 0
  for (const m of text.matchAll(/\[(\d{1,2})\]/g)) {
    const c = citations[Number(m[1]) - 1]
    if (!c) continue
    if (m.index! > last) out.push(text.slice(last, m.index))
    const chip = h('a', { class: 'ai-chip', href: `#/f/${encodeURIComponent(c.recordingId)}`, 'data-ai-chip': String(c.n), 'data-id': c.recordingId, 'data-at': String(c.atMs), title: c.link }, c.label)
    chip.addEventListener('click', () => askSeek(c.recordingId, c.atMs))
    out.push(chip)
    last = m.index! + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

export function askView(): HTMLElement {
  const input = h('input', { type: 'search', class: 'ai-input ai-ask-input', 'data-ai-ask-input': '', placeholder: 'What did we decide about the release?', 'aria-label': 'Question', maxlength: '2000' }) as HTMLInputElement
  const go = h('button', { type: 'submit', class: 'ai-btn ai-primary', 'data-ai-ask-go': '' }, aiIcon('ask'), 'Ask') as HTMLButtonElement
  const answer = h('div', { class: 'ai-answer', 'data-ai-answer': '', role: 'status' }, 'Ask a question. Answers cite the moments they come from.')
  const by = h('span', { class: 'ai-by', 'data-ai-answer-by': '' }, '')
  const list = h('ol', { class: 'ai-list', 'data-ai-citations': '' })
  const field = (name: keyof MomentFilters, label: string, type = 'text', placeholder = ''): HTMLInputElement =>
    h('input', { type, class: 'ai-input ai-filter', 'data-ai-filter': name, 'aria-label': label, placeholder, maxlength: '80', title: label }) as HTMLInputElement
  const filters = { person: field('person', 'Person', 'text', 'Person'), tag: field('tag', 'Tag', 'text', 'Tag'), from: field('from', 'From date', 'date'), to: field('to', 'To date', 'date') }
  const filterRow = h('div', { class: 'ai-filters', 'data-ai-filters': '' }, ...Object.values(filters))
  const form = h('form', { class: 'ai-ask-form', 'data-ai-ask': '' }, input, go)
  const chosen = (): MomentFilters => Object.fromEntries(Object.entries(filters).map(([k, el]) => [k, el.value.trim()]).filter(([, v]) => v))
  const show = (a: Answer): void => {
    answer.replaceChildren(...answerNodes(a.answer, a.citations))
    const how = a.mode === 'hybrid' ? 'by words and meaning' : 'by words'
    by.textContent = `Answered by ${PROVIDER_LABEL[a.provider]}${a.model ? ` (${a.model})` : ''}, ${a.citations.length} ${a.citations.length === 1 ? 'moment' : 'moments'}, searched ${how}${a.warning ? `. ${a.warning}` : ''}`
    fill(a.citations)
  }
  const fill = (citations: Citation[]): void => {
    while (list.children.length < citations.length) {
      const row = h('li', { class: 'ai-row', 'data-ai-citation': '' },
        h('span', { class: 'ai-cite-n' }), h('a', { class: 'ai-time', 'data-ai-cite-link': '' }), h('span', { class: 'ai-row-text' }))
      row.querySelector('a')!.addEventListener('click', () => askSeek(row.dataset['id'] ?? '', Number(row.dataset['at'] ?? 0)))
      list.append(row)
    }
    Array.from(list.children).forEach((el, i) => {
      const row = el as HTMLElement
      const c = citations[i]
      row.hidden = !c
      if (!c) return
      row.dataset['id'] = c.recordingId
      row.dataset['at'] = String(c.atMs)
      row.querySelector('.ai-cite-n')!.textContent = `[${c.n}]`
      const a = row.querySelector('a')!
      a.setAttribute('href', `#/f/${encodeURIComponent(c.recordingId)}`)
      a.textContent = `${c.title} ${clock(c.atMs)}`
      row.querySelector('.ai-row-text')!.textContent = c.speaker ? `${c.speaker}: ${c.text}` : c.text
    })
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const q = input.value.trim()
    if (!q) return
    go.disabled = true
    answer.textContent = 'Looking through your recordings...'
    void ai.ask(q, chosen()).then(show, (err: Error) => { answer.textContent = err.message }).finally(() => { go.disabled = false })
  })
  return h('section', { class: 'rv ai-ask', 'data-view': 'ask' },
    h('header', { class: 'rv-viewhead' }, h('div', {}, h('h1', {}, 'Ask your recordings'),
      h('p', { class: 'rv-sub' }, 'Search and chat over every transcript, title, chapter, comment and document in your library, by words and by meaning. Nothing leaves this computer unless a language model is the provider in Settings, AI and Assistant is on.'))),
    form,
    filterRow,
    h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Answer'), by, h('span', { class: 'ai-editor-tools' }, copyButton(() => answer.textContent ?? '', { 'data-ai-answer-copy': '' }))),
    answer,
    h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Moments')),
    h('div', { class: 'ai-scroll ai-scroll-tall' }, list),
  )
}

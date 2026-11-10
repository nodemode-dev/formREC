/**
 * #/ask, "Ask your recordings": a question across the library, answered with numbered citations to moments. The answer
 * box and the citation list have fixed heights from the first frame; answers fill them in place.
 */
import { h } from './dom.js'
import { ai, aiIcon, askSeek, clock, copyButton, PROVIDER_LABEL, type Citation } from './ai-client.js'

export function askView(): HTMLElement {
  const input = h('input', { type: 'search', class: 'ai-input ai-ask-input', 'data-ai-ask-input': '', placeholder: 'What did we decide about the release?', 'aria-label': 'Question', maxlength: '2000' }) as HTMLInputElement
  const go = h('button', { type: 'submit', class: 'ai-btn ai-primary', 'data-ai-ask-go': '' }, aiIcon('ask'), 'Ask') as HTMLButtonElement
  const answer = h('div', { class: 'ai-answer', 'data-ai-answer': '', role: 'status' }, 'Ask a question. Answers cite the moments they come from.')
  const by = h('span', { class: 'ai-by', 'data-ai-answer-by': '' }, '')
  const list = h('ol', { class: 'ai-list', 'data-ai-citations': '' })
  const form = h('form', { class: 'ai-ask-form', 'data-ai-ask': '' }, input, go)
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
      row.querySelector('.ai-row-text')!.textContent = c.text
    })
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const q = input.value.trim()
    if (!q) return
    go.disabled = true
    answer.textContent = 'Looking through your recordings...'
    void ai.ask(q).then((a) => {
      answer.textContent = a.answer
      by.textContent = `Answered by ${PROVIDER_LABEL[a.provider]}${a.model ? ` (${a.model})` : ''}, ${a.citations.length} ${a.citations.length === 1 ? 'moment' : 'moments'}`
      fill(a.citations)
    }, (err: Error) => { answer.textContent = err.message }).finally(() => { go.disabled = false })
  })
  return h('section', { class: 'rv ai-ask', 'data-view': 'ask' },
    h('header', { class: 'rv-viewhead' }, h('div', {}, h('h1', {}, 'Ask your recordings'),
      h('p', { class: 'rv-sub' }, 'Search and chat over every transcript, title and chapter in your library. Nothing leaves this computer unless the Anthropic API is the provider in Settings.'))),
    form,
    h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Answer'), by, h('span', { class: 'ai-editor-tools' }, copyButton(() => answer.textContent ?? '', { 'data-ai-answer-copy': '' }))),
    answer,
    h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Moments')),
    h('div', { class: 'ai-scroll ai-scroll-tall' }, list),
  )
}

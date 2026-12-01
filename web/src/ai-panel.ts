/**
 * The player's AI panel (Summary, Tasks, Documents, Messages) and its "Prompt for agent" action. Everything is built in
 * the panel's first frame with fixed-size boxes (inputs, textareas with set rows, lists in scrolling boxes of fixed
 * height); ai.json arrives later and only fills values and text in place.
 */
import { h } from './dom.js'
import type { PlayerContext } from './features/registry.js'
import { jiraRow } from './ai-jira.js'
import { ai, aiIcon, clock, copyButton, download, LABELS, markdownToHtml, PROVIDER_LABEL, takeSeek, type AiFile, type Item, type Output, type Target, type Tone } from './ai-client.js'

const DOCS = ['doc-guide', 'doc-sop', 'doc-pr', 'doc-qa', 'doc-code', 'doc-confluence', 'issue-jira', 'issue-linear', 'issue-github']
const MESSAGES = ['msg-slack', 'msg-teams', 'msg-email', 'msg-jira']
const EXTRAS = ['notes', 'speaker-notes', 'cuts', 'overlays', 'jira-updates']
const TONES: Tone[] = ['neutral', 'friendly', 'formal', 'brief']

interface Editor { kind(): string; fill(file: AiFile): void }

function select(attrs: Record<string, string>, options: [string, string][]): HTMLSelectElement {
  return h('select', { class: 'ai-select', ...attrs }, ...options.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement
}

function whoMade(out: Output | undefined): string {
  if (!out) return 'Not made yet'
  return `By ${PROVIDER_LABEL[out.provider]}${out.model ? ` (${out.model})` : ''}`
}

/** The panel's state: the latest ai.json and the editors that show it. */
class PanelState {
  file: AiFile = { ai: 1, outputs: {}, frames: [] }
  readonly editors: Editor[] = []
  constructor(readonly ctx: PlayerContext, readonly note: HTMLElement) {}

  show(file: AiFile): void {
    this.file = file
    for (const e of this.editors) e.fill(file)
  }

  say(text: string): void {
    if (this.note.textContent !== text) this.note.textContent = text
  }

  async run(work: () => Promise<AiFile>, busy: string, doneText = 'Done.'): Promise<void> {
    this.say(busy)
    try {
      this.show(await work())
      this.say(doneText)
    } catch (error) {
      this.say((error as Error).message)
    }
  }

  generate(kinds: string[], opts: { tone?: Tone; target?: Target } = {}): Promise<void> {
    return this.run(() => ai.generate(this.ctx.rec.id, kinds, opts), `Making ${kinds.length === 1 ? LABELS[kinds[0]!] ?? kinds[0] : `${kinds.length} outputs`}...`)
  }
}

/** One output in a textarea (or an input), optionally with a kind picker, saved as an edit when it changes. */
function outputEditor(state: PanelState, opts: {
  id: string; kinds: string[]; rows: number; single?: boolean; tone?: boolean; title?: string
  extra?: (kind: () => string) => HTMLElement[]
}): HTMLElement {
  const picker = opts.kinds.length > 1 ? select({ 'data-ai-kind': opts.id, 'aria-label': `${opts.title ?? 'Output'} kind` }, opts.kinds.map((k) => [k, LABELS[k] ?? k])) : null
  const tone = opts.tone ? select({ 'data-ai-tone': opts.id, 'aria-label': 'Tone' }, TONES.map((t) => [t, t[0]!.toUpperCase() + t.slice(1)])) : null
  const kind = (): string => picker?.value ?? opts.kinds[0]!
  const box = (opts.single
    ? h('input', { type: 'text', class: 'ai-input', 'data-ai-out': opts.id, 'aria-label': opts.title ?? opts.id })
    : h('textarea', { class: 'ai-text', rows: String(opts.rows), 'data-ai-out': opts.id, spellcheck: 'true', 'aria-label': opts.title ?? opts.id })) as HTMLInputElement | HTMLTextAreaElement
  box.placeholder = 'Not made yet. Use the spark to make it.'
  const by = h('span', { class: 'ai-by', 'data-ai-by': opts.id }, 'Not made yet')
  const regen = h('button', { type: 'button', class: 'ai-iconbtn', title: 'Make again', 'aria-label': 'Make again', 'data-ai-regen': opts.id }, aiIcon('spark')) as HTMLButtonElement
  regen.addEventListener('click', () => void state.generate([kind()], { tone: (tone?.value as Tone | undefined) }))
  box.addEventListener('change', () => void state.run(() => ai.set(state.ctx.rec.id, kind(), box.value), 'Saving your edit...', 'Your edit is saved.'))
  const fill = (file: AiFile): void => {
    const out = file.outputs[kind()]
    const text = out?.text ?? ''
    if (box.value !== text && document.activeElement !== box) box.value = text
    const who = whoMade(out)
    if (by.textContent !== who) by.textContent = who
    if (tone && out?.tone && tone.value !== out.tone) tone.value = out.tone
  }
  picker?.addEventListener('change', () => fill(state.file))
  state.editors.push({ kind, fill })
  return h('div', { class: 'ai-editor', 'data-ai-editor': opts.id },
    h('div', { class: 'ai-editor-head' },
      opts.title ? h('strong', { class: 'ai-editor-title' }, opts.title) : null,
      picker, tone, by,
      h('span', { class: 'ai-editor-tools' }, ...(opts.extra?.(kind) ?? []), copyButton(() => box.value, { 'data-ai-copy': opts.id }), regen),
    ),
    box,
  )
}

/** Rows of a timed list, reused in place: extra rows are hidden, never removed and re-added. */
function syncRows(list: HTMLElement, items: readonly Item[], make: () => HTMLElement, update: (row: HTMLElement, item: Item, i: number) => void): void {
  while (list.children.length < items.length) list.append(make())
  Array.from(list.children).forEach((row, i) => {
    const el = row as HTMLElement
    const item = items[i]
    el.hidden = !item
    if (item) update(el, item, i)
  })
}

function setText(el: Element | null, text: string): void {
  if (el && el.textContent !== text) el.textContent = text
}

function tasksPage(state: PanelState): HTMLElement {
  const { ctx } = state
  const tasks = h('ul', { class: 'ai-list', 'data-ai-tasks': '' })
  const empty = h('p', { class: 'ai-empty', 'data-ai-tasks-empty': '' }, 'No tasks yet.')
  const links = h('ul', { class: 'ai-list ai-list-short', 'data-ai-ctas': '' })
  const fill = (file: AiFile): void => {
    const items = file.outputs['tasks']?.items ?? []
    empty.hidden = items.length > 0
    syncRows(tasks, items, () => {
      const box = h('input', { type: 'checkbox', class: 'ai-check', 'data-ai-task-check': '' }) as HTMLInputElement
      const row = h('li', { class: 'ai-row', 'data-ai-task': '' }, box,
        h('button', { type: 'button', class: 'ai-time', 'data-ai-seek': '' }), h('span', { class: 'ai-row-text' }))
      box.addEventListener('change', () => void state.run(() => ai.task(ctx.rec.id, Number(row.dataset['n']), box.checked), 'Saving...', box.checked ? 'Checked off.' : 'Not done.'))
      row.querySelector('[data-ai-seek]')!.addEventListener('click', () => ctx.seek(Number(row.dataset['at'] ?? 0)))
      return row
    }, (row, item, i) => {
      row.dataset['n'] = String(i)
      row.dataset['at'] = String(item.atMs ?? 0)
      row.classList.toggle('is-done', item.done === true)
      const check = row.querySelector<HTMLInputElement>('[data-ai-task-check]')!
      if (check.checked !== (item.done === true)) check.checked = item.done === true
      setText(row.querySelector('[data-ai-seek]'), clock(item.atMs ?? 0))
      setText(row.querySelector('.ai-row-text'), item.text)
    })
    const ctas = (file.outputs['ctas']?.items ?? []).filter((c) => c.url && /^https?:\/\//.test(c.url))
    syncRows(links, ctas, () => {
      const row = h('li', { class: 'ai-row', 'data-ai-cta': '' },
        h('button', { type: 'button', class: 'ai-time', 'data-ai-seek': '' }),
        h('a', { class: 'ai-row-text', target: '_blank', rel: 'noopener noreferrer' }))
      row.querySelector('[data-ai-seek]')!.addEventListener('click', () => ctx.seek(Number(row.dataset['at'] ?? 0)))
      return row
    }, (row, item) => {
      row.dataset['at'] = String(item.atMs ?? 0)
      setText(row.querySelector('[data-ai-seek]'), clock(item.atMs ?? 0))
      const a = row.querySelector('a')!
      if (a.getAttribute('href') !== item.url) a.setAttribute('href', item.url!)
      setText(a, `${item.text} (${item.url})`)
    })
  }
  state.editors.push({ kind: () => 'tasks', fill })
  const regen = (kind: string): HTMLElement => {
    const b = h('button', { type: 'button', class: 'ai-iconbtn', title: 'Make again', 'aria-label': 'Make again', 'data-ai-regen': kind }, aiIcon('spark'))
    b.addEventListener('click', () => void state.generate([kind]))
    return b
  }
  return h('div', { class: 'ai-page', 'data-ai-page': 'tasks', hidden: true },
    h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Tasks'), h('span', { class: 'ai-by' }, 'Found in what was said; check them off.'), h('span', { class: 'ai-editor-tools' }, regen('tasks'))),
    h('div', { class: 'ai-scroll ai-scroll-tall' }, empty, tasks),
    h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Links to offer'), h('span', { class: 'ai-by' }, 'Pages and URLs from the recording.'), h('span', { class: 'ai-editor-tools' }, regen('ctas'))),
    h('div', { class: 'ai-scroll' }, links),
  )
}

/**
 * Chapters from screen changes: one icon in the chapters editor's tools (its slot is there from the first frame). It asks
 * for the suggestions, shows them in a confirm, and saves them as the person's own edit only when accepted.
 */
function scenesAction(state: PanelState): HTMLElement[] {
  const b = h('button', {
    type: 'button', class: 'ai-iconbtn', title: 'Suggest chapters from screen changes', 'aria-label': 'Suggest chapters from screen changes', 'data-ai-scenes': '',
  }, aiIcon('scenes')) as HTMLButtonElement
  b.addEventListener('click', () => {
    void (async () => {
      state.say('Looking at the screen changes...')
      b.disabled = true
      try {
        const found = await ai.scenes(state.ctx.rec.id)
        if (found.suggestions.length === 0) return state.say(found.note ?? 'No chapters found from the screen.')
        state.say(found.note ?? 'Chapters suggested from the screen.')
        if (!confirm(`Use these ${found.suggestions.length} chapters from the screen changes? They replace the chapters in the box.\n\n${found.text}`)) return
        await state.run(() => ai.set(state.ctx.rec.id, 'chapters', found.text), 'Saving your chapters...', 'The chapters are saved.')
      } catch (error) {
        state.say((error as Error).message)
      } finally {
        b.disabled = false
      }
    })()
  })
  return [b]
}

function summaryPage(state: PanelState): HTMLElement {
  const { ctx } = state
  const use = (kind: 'title' | 'summary'): HTMLElement[] => [h('button', {
    type: 'button', class: 'ai-iconbtn ai-use', title: `Use as the recording's ${kind}`, 'aria-label': `Use as the recording's ${kind}`, 'data-ai-apply': kind,
    onclick: () => {
      state.say('Saving...')
      void ai.apply(ctx.rec.id, kind).then(() => { state.say(`The recording's ${kind} is updated.`); ctx.reload() }, (e: Error) => state.say(e.message))
    },
  }, 'Use')]
  const script = h('textarea', { class: 'ai-text', rows: '3', 'data-ai-voice-script': '', 'aria-label': 'Voice-over script', placeholder: 'The script to speak. Empty: what was said.' }) as HTMLTextAreaElement
  const audio = h('audio', { controls: true, preload: 'none', class: 'ai-audio', 'data-ai-voice-audio': '' }) as HTMLAudioElement
  const engine = h('span', { class: 'ai-by', 'data-ai-voice-engine': '' }, 'Synthesised voice: none yet')
  const speak = h('button', { type: 'button', class: 'ai-btn', 'data-ai-voice': '' }, aiIcon('spark'), 'Synthesise')
  speak.addEventListener('click', () => void state.run(() => ai.voice(ctx.rec.id, script.value.trim()), 'Synthesising...', 'The voice-over is ready.'))
  state.editors.push({
    kind: () => 'voice',
    fill: (file) => {
      if (!file.voice) return
      setText(engine, `Synthesised voice (${file.voice.engine}), not a recording of a person`)
      if (!script.value && document.activeElement !== script) script.value = file.voice.script
      const src = `${ctx.src(file.voice.file)}${ctx.src(file.voice.file).includes('?') ? '&' : '?'}v=${encodeURIComponent(file.voice.at)}`
      if (audio.getAttribute('src') !== src) audio.setAttribute('src', src)
    },
  })
  return h('div', { class: 'ai-page', 'data-ai-page': 'summary' },
    outputEditor(state, { id: 'title', kinds: ['title'], rows: 1, single: true, title: 'Title', extra: () => use('title') }),
    outputEditor(state, { id: 'summary', kinds: ['summary'], rows: 4, title: 'Summary', extra: () => use('summary') }),
    outputEditor(state, { id: 'chapters', kinds: ['chapters'], rows: 5, title: 'Chapters', extra: () => scenesAction(state) }),
    outputEditor(state, { id: 'extras', kinds: EXTRAS, rows: 6, title: 'More' }),
    h('div', { class: 'ai-editor', 'data-ai-editor': 'voice' },
      h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Voice-over'), engine, h('span', { class: 'ai-editor-tools' }, speak)),
      script, audio),
  )
}

function documentsPage(state: PanelState): HTMLElement {
  const { ctx } = state
  const frames = h('button', { type: 'button', class: 'ai-btn', 'data-ai-frames': '', title: 'Take a picture at each step for guides' }, 'Frames')
  frames.addEventListener('click', () => void state.run(() => ai.frames(ctx.rec.id), 'Taking a frame at each step...', 'Frames are ready; make the document again to use them.'))
  const count = h('span', { class: 'ai-by', 'data-ai-frame-count': '' }, 'No frames')
  state.editors.push({ kind: () => 'frames', fill: (file) => setText(count, file.frames.length === 0 ? 'No frames' : `${file.frames.length} frames`) })
  const saveAs = (kind: () => string): HTMLElement[] => {
    const md = h('button', { type: 'button', class: 'ai-btn', 'data-ai-download': 'md', title: 'Download as Markdown' }, '.md')
    md.addEventListener('click', () => download(`${ctx.rec.id}-${kind()}.md`, state.file.outputs[kind()]?.text ?? '', 'text/markdown'))
    const html = h('button', { type: 'button', class: 'ai-btn', 'data-ai-download': 'html', title: 'Download as an HTML page' }, '.html')
    html.addEventListener('click', () => download(`${ctx.rec.id}-${kind()}.html`, markdownToHtml(state.file.outputs[kind()]?.text ?? '', ctx.rec.title), 'text/html'))
    return [md, html]
  }
  return h('div', { class: 'ai-page', 'data-ai-page': 'documents', hidden: true },
    h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Step pictures'), count, h('span', { class: 'ai-editor-tools' }, frames)),
    outputEditor(state, { id: 'document', kinds: DOCS, rows: 16, title: 'Document', extra: saveAs }),
  )
}

function messagesPage(state: PanelState): HTMLElement {
  return h('div', { class: 'ai-page', 'data-ai-page': 'messages', hidden: true },
    outputEditor(state, { id: 'message', kinds: MESSAGES, rows: 12, title: 'Message', tone: true }),
  )
}

const PAGES: [string, string][] = [['summary', 'Summary'], ['tasks', 'Tasks'], ['documents', 'Documents'], ['messages', 'Messages']]

export function aiPanel(ctx: PlayerContext): HTMLElement {
  const note = h('p', { class: 'ai-note', 'data-ai-note': '', role: 'status' }, 'Loading...')
  const state = new PanelState(ctx, note)
  const provider = h('span', { class: 'ai-provider', 'data-ai-provider': '' }, 'Provider')
  const all = h('button', { type: 'button', class: 'ai-btn', 'data-ai-generate-all': '' }, aiIcon('spark'), 'Make all')
  all.addEventListener('click', () => void state.generate(['title', 'summary', 'chapters', 'tasks', 'ctas', 'notes']))
  const tabs = PAGES.map(([id, label], i) => h('button', { type: 'button', role: 'tab', class: 'ai-tab', 'data-ai-tab': id, 'aria-selected': String(i === 0) }, label))
  const strip = h('div', { class: 'ai-tabs', role: 'tablist', 'data-ai-tabs': '' }, ...tabs)
  const pages = [summaryPage(state), tasksPage(state), documentsPage(state), messagesPage(state)]
  strip.addEventListener('click', (e) => {
    const want = (e.target as HTMLElement).closest<HTMLElement>('[data-ai-tab]')?.dataset['aiTab']
    if (!want) return
    for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset['aiTab'] === want))
    for (const p of pages) p.hidden = p.dataset['aiPage'] !== want
  })
  const root = h('div', { class: 'ai-panel', 'data-ai-panel': '' },
    h('div', { class: 'ai-bar' }, aiIcon('spark'), provider, all), strip, ...pages, note)
  void ai.settings().then((s) => setText(provider, `With ${PROVIDER_LABEL[s.provider === 'anthropic' && !s.hasKey ? 'local' : s.provider]}`), () => setText(provider, 'Provider unknown'))
  void ai.read(ctx.rec.id).then((file) => {
    state.show(file)
    state.say(Object.keys(file.outputs).length === 0 ? 'Nothing made yet. Make all, or the spark beside one output.' : 'Edit any output; changes are saved when you leave the box.')
  }, (e: Error) => state.say(e.message))
  const seek = takeSeek(ctx.rec.id)
  if (seek !== undefined) {
    const go = (): void => ctx.seek(seek)
    if (ctx.video && ctx.video.readyState < 1) ctx.video.addEventListener('loadedmetadata', go, { once: true, signal: ctx.signal })
    else go()
  }
  return root
}

const TARGETS: [Target, string][] = [['claude', 'Claude Code'], ['cursor', 'Cursor'], ['codex', 'Codex']]

/** The player action: the recording as a step-by-step prompt for an agent, in a dialog (top layer: nothing moves). */
export function promptAction(ctx: PlayerContext): HTMLElement {
  const open = h('button', { type: 'button', class: 'rv-btn', 'data-ai-prompt-open': '' }, aiIcon('agent'), 'Prompt for agent')
  const target = select({ 'data-ai-prompt-target': '', 'aria-label': 'Agent' }, TARGETS)
  const text = h('textarea', { class: 'ai-text ai-prompt-text', rows: '20', readonly: true, 'data-ai-prompt-text': '', 'aria-label': 'Prompt' }) as HTMLTextAreaElement
  const status = h('span', { class: 'ai-by', 'data-ai-prompt-by': '' }, '')
  const remake = h('button', { type: 'button', class: 'ai-btn', 'data-ai-prompt-regen': '' }, aiIcon('spark'), 'Make with the provider')
  const close = h('button', { type: 'button', class: 'ai-btn', 'data-ai-prompt-close': '' }, 'Close')
  const jira = jiraRow(ctx, () => target.value as Target)
  const dialog = h('dialog', { class: 'ai-dialog', 'data-ai-prompt-dialog': '', 'aria-label': 'Prompt for agent' },
    h('div', { class: 'ai-editor-head' }, h('strong', { class: 'ai-editor-title' }, 'Prompt for agent'), target, status,
      h('span', { class: 'ai-editor-tools' }, copyButton(() => text.value, { 'data-ai-prompt-copy': '' }), remake, close)),
    h('p', { class: 'ai-by' }, 'Paste it into your agent, or let an agent with FormREC\'s MCP server call formrec_agent_prompt with this recording\'s id.'),
    text,
    jira.root,
  ) as HTMLDialogElement
  const show = (out: Output | undefined): void => {
    text.value = out?.text ?? ''
    setText(status, whoMade(out))
  }
  const load = async (provider?: 'local'): Promise<void> => {
    setText(status, 'Making...')
    try {
      const want = target.value as Target
      const file = await ai.read(ctx.rec.id)
      const saved = file.outputs['agent-prompt']
      if (saved && (saved.target ?? 'claude') === want && provider) return show(saved)
      show((await ai.generate(ctx.rec.id, ['agent-prompt'], { target: want, ...(provider ? { provider } : {}) })).outputs['agent-prompt'])
    } catch (error) {
      setText(status, (error as Error).message)
    }
  }
  open.addEventListener('click', () => { dialog.showModal(); void load('local'); jira.refresh() })
  target.addEventListener('change', () => void load('local'))
  remake.addEventListener('click', () => void load())
  close.addEventListener('click', () => dialog.close())
  return h('span', { class: 'ai-action', 'data-ai-action': '' }, open, dialog)
}

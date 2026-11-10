/**
 * Settings, AI: the provider (local templates, the Anthropic API with a key, or your agent over MCP), the key (sent once,
 * kept in the data folder at 0600, never shown again), the model, and which outputs to make after a recording is saved.
 * Rows have fixed heights; values are filled in place once the server answers.
 */
import { h } from './dom.js'
import { ai, LABELS, type AiSettings, type ProviderId } from './ai-client.js'

const AUTO = ['title', 'summary', 'chapters', 'tasks', 'ctas', 'notes', 'agent-prompt', 'doc-guide', 'msg-slack', 'msg-email']
const MODELS = ['claude-sonnet-4-5', 'claude-opus-4-5', 'claude-haiku-4-5']

function row(label: string, hint: string, control: HTMLElement, attrs: Record<string, string> = {}): HTMLElement {
  return h('div', { class: 'settings-row', ...attrs }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), control)
}

export function aiSettings(): HTMLElement {
  const provider = h('select', { 'data-ai-set': 'provider', 'aria-label': 'AI provider' },
    h('option', { value: 'local' }, 'Local templates (no network)'),
    h('option', { value: 'anthropic' }, 'Anthropic API (your key)'),
    h('option', { value: 'agent' }, 'Your agent over MCP')) as HTMLSelectElement
  const key = h('input', { type: 'password', class: 'ai-input', 'data-ai-set': 'key', autocomplete: 'off', placeholder: 'sk-ant-...', 'aria-label': 'Anthropic API key' }) as HTMLInputElement
  const saveKey = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'save-key' }, 'Save key')
  const forget = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'forget-key' }, 'Forget')
  const keyState = h('span', { class: 'settings-value', 'data-ai-key-state': '' }, 'No key')
  const model = h('input', { type: 'text', class: 'ai-input', 'data-ai-set': 'model', list: 'ai-models', 'aria-label': 'Model', spellcheck: 'false' }) as HTMLInputElement
  const models = h('datalist', { id: 'ai-models' }, ...MODELS.map((m) => h('option', { value: m })))
  const state = h('span', { class: 'settings-value ai-set-state', 'data-ai-set-state': '' }, '')
  const boxes = AUTO.map((k) => h('label', { class: 'ai-auto' }, h('input', { type: 'checkbox', 'data-ai-auto': k }), h('span', {}, LABELS[k] ?? k)))
  const show = (s: AiSettings): void => {
    provider.value = s.provider
    if (document.activeElement !== model) model.value = s.model
    keyState.textContent = s.hasKey ? 'A key is saved' : 'No key'
    for (const b of boxes) {
      const input = b.querySelector('input')!
      input.checked = s.auto.includes(input.dataset['aiAuto']!)
    }
  }
  const save = (patch: Parameters<typeof ai.setSettings>[0], done = 'Saved.'): void => {
    state.textContent = 'Saving...'
    void ai.setSettings(patch).then((s) => { show(s); state.textContent = done }, (e: Error) => { state.textContent = e.message })
  }
  provider.addEventListener('change', () => save({ provider: provider.value as ProviderId }))
  model.addEventListener('change', () => { if (model.value.trim()) save({ model: model.value.trim() }) })
  saveKey.addEventListener('click', () => {
    const value = key.value.trim()
    if (!value) return
    key.value = ''
    save({ key: value }, 'The key is saved on this computer.')
  })
  forget.addEventListener('click', () => save({ key: null }, 'The key is forgotten.'))
  for (const b of boxes) b.querySelector('input')!.addEventListener('change', () => {
    save({ auto: boxes.map((x) => x.querySelector('input')!).filter((i) => i.checked).map((i) => i.dataset['aiAuto']!) })
  })
  void ai.settings().then(show, () => { state.textContent = 'Not available' })
  return h('div', { class: 'ai-settings', 'data-ai-settings': '' },
    h('div', { class: 'settings-group' },
      row('Provider', 'Who writes titles, summaries, documents and messages. Local templates always work; the Anthropic API sends the transcript to Anthropic; your agent (Claude Code, Codex, Cursor) writes them through formrec_ai_material and formrec_ai_set.', provider),
      row('Anthropic key', 'Saved in ai/key.json, yours only; never shown again.', h('div', { class: 'ai-keyrow' }, key, saveKey, forget, keyState)),
      row('Model', 'The Anthropic model to use.', h('div', {}, model, models)),
      row('State', 'What the last change did.', state),
    ),
    h('div', { class: 'settings-group' },
      h('div', { class: 'settings-row ai-auto-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'After a recording is saved'), h('span', {}, 'Made automatically with local templates or the Anthropic API (never your agent).')),
        h('div', { class: 'ai-auto-grid' }, ...boxes))),
    h('ol', { class: 'settings-steps' },
      h('li', {}, 'Your agent: connect FormRec\'s MCP server (Agents, above), then ask it to "write the summary of recording <id> with formrec_ai_material and save it with formrec_ai_set".'),
      h('li', {}, 'Record for agent: in the player, Prompt for agent turns a recording into a step-by-step task for Claude Code, Cursor or Codex.'),
      h('li', {}, h('a', { href: '#/ask', 'data-ai-ask-link': '' }, 'Ask your recordings'), ' searches every transcript and cites the moments.')),
  )
}

/**
 * Settings, AI: the provider (local templates, a language model from Settings' providers, or your agent over MCP), the
 * language model provider (CONTRACTS.md C2: nine presets and your own), its key (sent once, kept in the key store,
 * never shown again), the model, the Assistant switch, and which outputs to make after a recording is saved.
 * Rows have fixed heights; values are filled in place once the server answers.
 */
import { h } from './dom.js'
import { ai, LABELS, type AiSettings, type IndexStatus, type ProviderId, type Providers } from './ai-client.js'

const AUTO = ['title', 'summary', 'chapters', 'tasks', 'ctas', 'notes', 'agent-prompt', 'doc-guide', 'msg-slack', 'msg-email']
const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']

function row(label: string, hint: string, control: HTMLElement, attrs: Record<string, string> = {}): HTMLElement {
  return h('div', { class: 'settings-row', ...attrs }, h('div', { class: 'settings-label' }, h('strong', {}, label), h('span', {}, hint)), control)
}

export function aiSettings(): HTMLElement {
  const provider = h('select', { 'data-ai-set': 'provider', 'aria-label': 'AI provider' },
    h('option', { value: 'local' }, 'Local templates (no network)'),
    h('option', { value: 'anthropic' }, 'A language model (choose it below)'),
    h('option', { value: 'agent' }, 'Your agent over MCP')) as HTMLSelectElement
  const active = h('select', { 'data-ai-set': 'active', 'aria-label': 'Language model provider' }) as HTMLSelectElement
  const address = h('input', { type: 'url', class: 'ai-input ai-embed-url', 'data-ai-set': 'address', 'aria-label': 'Provider address', spellcheck: 'false' }) as HTMLInputElement
  const addressSave = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'address-save' }, 'Save address') as HTMLButtonElement
  const listModels = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'list-models' }, 'List models')
  const ownName = h('input', { type: 'text', class: 'ai-input', 'data-ai-set': 'own-name', 'aria-label': 'Your provider\'s name', placeholder: 'My provider', spellcheck: 'false' }) as HTMLInputElement
  const ownUrl = h('input', { type: 'url', class: 'ai-input ai-embed-url', 'data-ai-set': 'own-url', 'aria-label': 'Your provider\'s address', placeholder: 'https://example.com/v1', spellcheck: 'false' }) as HTMLInputElement
  const ownAdd = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'own-add' }, 'Add')
  const ownRemove = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'own-remove' }, 'Remove this provider')
  const assistant = h('input', { type: 'checkbox', 'data-ai-set': 'assistant', 'aria-label': 'Ask answers with the language model' }) as HTMLInputElement
  const keyStore = h('span', { class: 'settings-value', 'data-ai-key-store': '' }, '')
  const key = h('input', { type: 'password', class: 'ai-input', 'data-ai-set': 'key', autocomplete: 'off', placeholder: 'Key', 'aria-label': 'Provider key' }) as HTMLInputElement
  const saveKey = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'save-key' }, 'Save key')
  const forget = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'forget-key' }, 'Forget')
  const keyState = h('span', { class: 'settings-value', 'data-ai-key-state': '' }, 'No key')
  const model = h('input', { type: 'text', class: 'ai-input', 'data-ai-set': 'model', list: 'ai-models', 'aria-label': 'Model', spellcheck: 'false' }) as HTMLInputElement
  const models = h('datalist', { id: 'ai-models' }, ...MODELS.map((m) => h('option', { value: m })))
  const state = h('span', { class: 'settings-value ai-set-state', 'data-ai-set-state': '' }, '')
  const embProvider = h('select', { 'data-ai-set': 'embed-provider', 'aria-label': 'Search by meaning' },
    h('option', { value: 'builtin' }, 'Built in (no model, nothing to set up)'),
    h('option', { value: 'ollama' }, 'Ollama on this computer'),
    h('option', { value: 'openai' }, 'OpenAI-compatible server (llama-server, LM Studio)')) as HTMLSelectElement
  const embModel = h('input', { type: 'text', class: 'ai-input', 'data-ai-set': 'embed-model', 'aria-label': 'Embedding model', placeholder: 'nomic-embed-text', spellcheck: 'false' }) as HTMLInputElement
  const embUrl = h('input', { type: 'url', class: 'ai-input ai-embed-url', 'data-ai-set': 'embed-url', 'aria-label': 'Embeddings server URL', placeholder: 'http://127.0.0.1:8080', spellcheck: 'false' }) as HTMLInputElement
  const embSave = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'embed-save' }, 'Save')
  const embRebuild = h('button', { type: 'button', class: 'btn', 'data-ai-set': 'embed-rebuild' }, 'Rebuild index')
  const indexState = h('span', { class: 'settings-value ai-index-state', 'data-ai-index-state': '' }, '')
  const showIndex = (s: IndexStatus): void => {
    indexState.textContent = s.warning ? s.warning : `${s.embedded} of ${s.chunks} passages in ${s.recordings} ${s.recordings === 1 ? 'recording' : 'recordings'}${s.pending > 0 ? ', working' : ''}${s.errors.length > 0 ? `, ${s.errors[0]!.error}` : ''}`
  }
  const boxes = AUTO.map((k) => h('label', { class: 'ai-auto' }, h('input', { type: 'checkbox', 'data-ai-auto': k }), h('span', {}, LABELS[k] ?? k)))
  let last: AiSettings | undefined
  const show = (s: AiSettings): void => {
    last = s
    provider.value = s.provider
    if (document.activeElement !== model) model.value = s.model
    const entry = s.providers.list.find((e) => e.id === s.providers.active)
    const wanted = s.providers.list.map((e) => `${e.id}\u0000${e.name}`).join('\u0001')
    if (active.dataset['list'] !== wanted) {
      active.replaceChildren(...s.providers.list.map((e) => h('option', { value: e.id }, e.kind === 'custom' ? `${e.name} (yours)` : e.name)))
      active.dataset['list'] = wanted
    }
    active.value = s.providers.active
    const local = entry?.kind === 'custom' || entry?.id === 'ollama' || entry?.id === 'lmstudio'
    if (document.activeElement !== address) address.value = entry?.base_url ?? ''
    address.disabled = !local
    addressSave.disabled = !local
    ownRemove.hidden = entry?.kind !== 'custom'
    assistant.checked = s.assistant.enabled
    keyStore.textContent = s.keyStore
    const end = s.keyEnds?.[s.providers.active]
    keyState.textContent = s.keys[s.providers.active] ? (end ? `A key is saved, ends ${end}` : 'A key is saved') : entry && (entry.id === 'ollama' || entry.id === 'lmstudio') ? 'No key needed' : 'No key'
    embProvider.value = s.embeddings.provider
    if (document.activeElement !== embModel) embModel.value = s.embeddings.model ?? ''
    if (document.activeElement !== embUrl) embUrl.value = s.embeddings.url ?? ''
    embModel.disabled = s.embeddings.provider === 'builtin'
    embUrl.disabled = s.embeddings.provider !== 'openai' && s.embeddings.provider !== 'ollama'
    for (const b of boxes) {
      const input = b.querySelector('input')!
      input.checked = s.auto.includes(input.dataset['aiAuto']!)
    }
  }
  const save = (patch: Parameters<typeof ai.setSettings>[0], done = 'Saved.'): Promise<boolean> => {
    state.textContent = 'Saving...'
    return ai.setSettings(patch).then((s) => { show(s); state.textContent = done; return true }, (e: Error) => { state.textContent = e.message; return false })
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
  const providersWith = (change: (p: Providers) => Providers): Providers | undefined => (last ? change(structuredClone(last.providers)) : undefined)
  active.addEventListener('change', () => {
    const next = providersWith((p) => ({ ...p, active: active.value }))
    if (next) void save({ providers: next })
  })
  addressSave.addEventListener('click', () => {
    const url = address.value.trim()
    const next = providersWith((p) => ({ ...p, list: p.list.map((e) => (e.id === p.active ? { ...e, base_url: url } : e)) }))
    if (next && url) void save({ providers: next })
  })
  listModels.addEventListener('click', () => {
    state.textContent = 'Asking the provider for its models...'
    void ai.models().then(({ models: found }) => {
      models.replaceChildren(...found.map((m) => h('option', { value: m.id })))
      state.textContent = found.length ? `${found.length} models listed; type or pick one in Model.` : 'The provider listed no models; type the model name.'
    }, (e: Error) => { state.textContent = e.message })
  })
  ownAdd.addEventListener('click', () => {
    const name = ownName.value.trim()
    const url = ownUrl.value.trim()
    if (!name || !/^https?:\/\/\S+$/.test(url)) { state.textContent = 'Give your provider a name and an http(s) address.'; return }
    const next = providersWith((p) => {
      let n = 1
      while (p.list.some((e) => e.id === `custom-${n}`)) n++
      const id = `custom-${n}`
      return { active: id, list: [...p.list, { id, kind: 'custom', name, base_url: url, model: '', key_ref: `provider:${id}` }] }
    })
    if (next) void save({ providers: next }, 'Added. Save its key and choose a model.').then((ok) => { if (ok) { ownName.value = ''; ownUrl.value = '' } })
  })
  ownRemove.addEventListener('click', () => {
    const next = providersWith((p) => ({ active: 'anthropic', list: p.list.filter((e) => e.id !== p.active || e.kind !== 'custom') }))
    if (next) void save({ providers: next }, 'Removed, with its key.')
  })
  assistant.addEventListener('change', () => save({ assistant: { enabled: assistant.checked } }))
  const embeddings = (): AiSettings['embeddings'] => ({
    provider: embProvider.value as AiSettings['embeddings']['provider'],
    ...(embModel.value.trim() && embProvider.value !== 'builtin' ? { model: embModel.value.trim() } : {}),
    ...(embUrl.value.trim() && embProvider.value !== 'builtin' ? { url: embUrl.value.trim() } : {}),
  })
  const reindexed = (rebuild: boolean): void => {
    indexState.textContent = 'Working...'
    void ai.reindex(rebuild).then(showIndex, (e: Error) => { indexState.textContent = e.message })
  }
  embProvider.addEventListener('change', () => {
    if (embProvider.value === 'builtin') void save({ embeddings: { provider: 'builtin' } }, 'Saved. The index is made again with the built-in vectors.').then((ok) => { if (ok) reindexed(false) })
    else { embModel.disabled = false; embUrl.disabled = false }
  })
  embSave.addEventListener('click', () => void save({ embeddings: embeddings() }, 'Saved. The index is made again with these vectors.').then((ok) => { if (ok) reindexed(false) }))
  embRebuild.addEventListener('click', () => reindexed(true))
  void ai.indexStatus().then(showIndex, () => { indexState.textContent = '' })
  for (const b of boxes) b.querySelector('input')!.addEventListener('change', () => {
    save({ auto: boxes.map((x) => x.querySelector('input')!).filter((i) => i.checked).map((i) => i.dataset['aiAuto']!) })
  })
  void ai.settings().then(show, () => { state.textContent = 'Not available' })
  return h('div', { class: 'ai-settings', 'data-ai-settings': '' },
    h('div', { class: 'settings-group' },
      row('Provider', 'Who writes titles, summaries, documents and messages. Local templates always work; a language model sends the transcript to the provider you choose below; your agent (Claude Code, Codex, Cursor) writes them through formrec_ai_material and formrec_ai_set.', provider),
      row('Language model', 'OpenCode, OpenCode Go, Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama, LM Studio, or your own.', active),
      row('Address', 'Ollama, LM Studio and your own providers can be at another address; the presets keep theirs.', h('div', { class: 'ai-embed-row' }, address, addressSave)),
      row('Key', 'The provider\'s key, sent only to its own address; never shown again.', h('div', { class: 'ai-keyrow' }, key, saveKey, forget, keyState)),
      row('Keys are kept in', 'Where FormREC keeps every key: the system keychain, or an encrypted file only you can read when there is none.', keyStore),
      row('Model', 'Type the model, or list what the provider offers.', h('div', { class: 'ai-embed-row' }, model, models, listModels)),
      row('Your own provider', 'Any OpenAI-compatible server: a name and its address (ending in /v1).', h('div', { class: 'ai-embed-row' }, ownName, ownUrl, ownAdd, ownRemove)),
      row('Assistant', 'Ask (in the agent dock) answers with the language model. Off: it answers from your recordings on this computer.', h('label', { class: 'ai-auto' }, assistant, h('span', {}, 'Ask answers with the language model'))),
      row('State', 'What the last change did.', state),
    ),
    h('div', { class: 'settings-group' },
      row('Search by meaning', 'Search inside recordings uses vectors. Built in: hashed word and character vectors, no model. Ollama (on this computer only) or an OpenAI-compatible server you run, such as llama.cpp\'s llama-server started with --embedding, or LM Studio: real embeddings from a model. That server receives the transcript text, so give the address of one on this computer or your own network. Changing it rebuilds the index.', embProvider),
      row('Embedding model', 'Ollama: the model you pulled (nomic-embed-text, all-minilm). Server: the model name it expects.', h('div', { class: 'ai-embed-row' }, embModel, embUrl, embSave)),
      row('Index', 'Passages with vectors, in ai/index/ in the data folder. Updated when a recording or its transcript changes.', h('div', { class: 'ai-embed-row' }, embRebuild, indexState)),
    ),
    h('div', { class: 'settings-group' },
      h('div', { class: 'settings-row ai-auto-row' }, h('div', { class: 'settings-label' }, h('strong', {}, 'After a recording is saved'), h('span', {}, 'Made automatically with local templates or the Anthropic API (never your agent).')),
        h('div', { class: 'ai-auto-grid' }, ...boxes))),
    h('ol', { class: 'settings-steps' },
      h('li', {}, 'Your agent: connect FormREC\'s MCP server (Agents, above), then ask it to "write the summary of recording <id> with formrec_ai_material and save it with formrec_ai_set".'),
      h('li', {}, 'Record for agent: in the player, Prompt for agent turns a recording into a step-by-step task for Claude Code, Cursor or Codex.'),
      h('li', {}, h('a', { href: '#/ask', 'data-ai-ask-link': '' }, 'Ask your recordings'), ' searches every transcript and cites the moments.')),
  )
}

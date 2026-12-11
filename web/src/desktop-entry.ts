/** Linux AppImage: the shell adds FormREC to the applications menu on first start (src-tauri/src/desktop_entry.rs). The
 * window says so once, with a Remove button, and Settings can turn the entry off and on again. */

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

interface EntryStatus { outcome: string; appimage: boolean; enabled: boolean; path: string }

const ADDED = 'FormREC was added to your applications menu. You can remove it now or turn this off at any time in Settings.'

function tauriInvoke(): Invoke | null {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: Invoke } }).__TAURI_INTERNALS__
  return typeof internals?.invoke === 'function' ? internals.invoke : null
}

async function readStatus(invoke: Invoke): Promise<EntryStatus | null> {
  try {
    return (await invoke('desktop_entry_status')) as EntryStatus
  } catch {
    return null
  }
}

function markRow(status: EntryStatus | null): void {
  const row = document.querySelector<HTMLElement>('[data-desktop-entry-row]')
  if (!row) return
  const show = !!status?.appimage
  if (row.hidden === show) row.hidden = !show
  const value = status?.enabled ? 'on' : 'off'
  for (const button of row.querySelectorAll<HTMLElement>('[data-desktop-entry-set]')) {
    const on = String(button.dataset.desktopEntrySet === value)
    if (button.getAttribute('aria-pressed') !== on) button.setAttribute('aria-pressed', on)
  }
}

function notice(onRemove: () => Promise<boolean>): void {
  const card = document.createElement('div')
  card.className = 'desktop-entry-notice'
  card.setAttribute('role', 'status')
  card.setAttribute('aria-live', 'polite')
  const text = document.createElement('p')
  text.className = 'desktop-entry-notice-text'
  text.textContent = ADDED
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'btn'
  remove.textContent = 'Remove'
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'btn btn-ghost'
  close.textContent = 'Dismiss'
  const actions = document.createElement('div')
  actions.className = 'desktop-entry-notice-actions'
  actions.append(remove, close)
  card.append(text, actions)
  close.addEventListener('click', () => card.remove())
  remove.addEventListener('click', () => {
    remove.disabled = true
    void onRemove().then((removed) => {
      text.textContent = removed ? 'FormREC left your applications menu. Settings can add it again.' : 'FormREC could not leave the applications menu.'
      remove.hidden = true
    })
  })
  document.body.append(card)
}

export function wireDesktopEntry(): void {
  const invoke = tauriInvoke()
  if (!invoke) return
  const set = async (on: boolean): Promise<boolean> => {
    let done = true
    try {
      await invoke('desktop_entry_set', { on })
    } catch {
      done = false
    }
    markRow(await readStatus(invoke))
    return done
  }
  document.addEventListener('click', (e) => {
    const value = (e.target as HTMLElement).closest<HTMLElement>('[data-desktop-entry-set]')?.dataset.desktopEntrySet
    if (value) void set(value === 'on')
  })
  void readStatus(invoke).then((status) => {
    markRow(status)
    if (status?.outcome === 'added') notice(() => set(false))
  })
}

const MIN = 180
const MAX = 420
const HIDE_UNDER = 120
const WIDTH_KEY = 'formrec.sidebar'
const HIDDEN_KEY = 'formrec.sidebarHidden'
const VAR = '--sidebar-w'

const root = document.documentElement
const hidden = (): boolean => root.dataset['sidebar'] === 'hidden'
const width = (): number => parseFloat(getComputedStyle(root).getPropertyValue(VAR)) || 232

function save(): void {
  try {
    const own = root.style.getPropertyValue(VAR)
    if (own) localStorage.setItem(WIDTH_KEY, own)
    else localStorage.removeItem(WIDTH_KEY)
    localStorage.setItem(HIDDEN_KEY, hidden() ? '1' : '0')
  } catch {
    return
  }
}

export function wireSidebar(): void {
  const seam = document.querySelector<HTMLElement>('[data-sidebar-seam]')
  const tab = document.querySelector<HTMLElement>('[data-sidebar-tab]')
  if (!seam || !tab) return
  const size = (to: number | null): void => {
    if (to === null) root.style.removeProperty(VAR)
    else root.style.setProperty(VAR, `${Math.round(Math.max(MIN, Math.min(MAX, to)))}px`)
    seam.setAttribute('aria-valuenow', String(width()))
  }
  const hide = (on: boolean): void => {
    if (on) root.dataset['sidebar'] = 'hidden'
    else delete root.dataset['sidebar']
    const say = on ? 'Show the side panel' : 'Hide the side panel'
    tab.title = say
    tab.setAttribute('aria-label', say)
    tab.setAttribute('aria-expanded', String(!on))
  }
  seam.setAttribute('aria-valuenow', String(width()))
  hide(hidden())
  tab.addEventListener('click', () => { hide(!hidden()); save() })
  seam.addEventListener('dblclick', () => { size(null); save() })
  seam.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    const from = width()
    const own = root.style.getPropertyValue(VAR) !== ''
    seam.setPointerCapture(e.pointerId)
    seam.classList.add('is-dragging')
    const end = (): void => {
      seam.classList.remove('is-dragging')
      seam.removeEventListener('pointermove', drag)
      seam.removeEventListener('pointerup', end)
      seam.removeEventListener('pointercancel', end)
      save()
    }
    const drag = (ev: PointerEvent): void => {
      const to = from + ev.clientX - e.clientX
      if (to >= HIDE_UNDER) { size(to); return }
      size(own ? from : null)
      hide(true)
      end()
    }
    seam.addEventListener('pointermove', drag)
    seam.addEventListener('pointerup', end)
    seam.addEventListener('pointercancel', end)
  })
  seam.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 32 : 8
    const to = e.key === 'ArrowRight' ? width() + step : e.key === 'ArrowLeft' ? width() - step : e.key === 'Home' ? MIN : e.key === 'End' ? MAX : e.key === 'Enter' ? null : undefined
    if (to === undefined) return
    e.preventDefault()
    size(to)
    save()
  })
}

/** The title bar's menus and view tabs, already in index.html; this only opens, closes and marks them. */
export function wireChrome(): void {
  const menus = [...document.querySelectorAll<HTMLElement>('.menu')]
  const close = (except?: HTMLElement): void => {
    for (const menu of menus) {
      if (menu === except) continue
      menu.querySelector('.menu-button')?.setAttribute('aria-expanded', 'false')
      const list = menu.querySelector<HTMLElement>('.menu-list')
      if (list) list.hidden = true
    }
  }
  for (const menu of menus) {
    const button = menu.querySelector<HTMLButtonElement>('.menu-button')
    const list = menu.querySelector<HTMLElement>('.menu-list')
    if (!button || !list) continue
    button.addEventListener('click', () => {
      const open = list.hidden
      close(menu)
      list.hidden = !open
      button.setAttribute('aria-expanded', String(open))
      if (open) list.querySelector<HTMLElement>('.menu-item')?.focus()
    })
    button.addEventListener('pointerenter', () => {
      if (menus.some((m) => m !== menu && !m.querySelector<HTMLElement>('.menu-list')?.hidden)) button.click()
    })
    list.addEventListener('click', (e) => { if ((e.target as HTMLElement).closest('.menu-item')) close() })
  }
  document.addEventListener('pointerdown', (e) => { if (!(e.target as HTMLElement).closest('.menu')) close() })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close() })
}

export function markRoute(hash: string): void {
  const name = hash.startsWith('/library') ? 'library' : hash.startsWith('/record') ? 'record' : hash === '/' ? 'home' : ''
  for (const tab of document.querySelectorAll<HTMLElement>('.tabs [data-route]')) {
    if (tab.dataset.route === name) tab.setAttribute('aria-current', 'page')
    else tab.removeAttribute('aria-current')
  }
}

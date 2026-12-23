const NOT_TYPED = ['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'];
const TYPED = `textarea, input:not(${NOT_TYPED.map((type) => `[type="${type}"]`).join(', ')}), .xterm`;

export function keepsBrowserMenu(event: Event): boolean {
  const at = event.composedPath()[0] as HTMLElement | undefined;
  if (!at || at.nodeType !== 1) return false;
  return at.isContentEditable || at.closest(TYPED) !== null;
}

export function hideBrowserMenu(page: Document = document): void {
  if (/Android/.test(navigator.userAgent)) return;
  page.addEventListener('contextmenu', (event) => {
    if (!keepsBrowserMenu(event)) event.preventDefault();
  });
}

const MAC = /Mac/.test(navigator.platform);

export function isReloadOrBack(event: KeyboardEvent): boolean {
  if (event.key === 'F5' || event.key === 'BrowserRefresh' || event.key === 'BrowserBack') return true;
  const r = event.code === 'KeyR' || event.key === 'r' || event.key === 'R';
  if (MAC) return event.metaKey && !event.ctrlKey && !event.altKey && (r || event.key === '[');
  if (event.ctrlKey && !event.altKey && !event.metaKey) return r;
  return event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowLeft';
}

export function holdPageWhile(busy: () => boolean): void {
  window.addEventListener('keydown', (event) => { if (isReloadOrBack(event) && busy()) event.preventDefault(); }, true);
  window.addEventListener('mouseup', (event) => { if (event.button === 3 && busy()) event.preventDefault(); }, true);
  window.addEventListener('beforeunload', (event) => { if (busy()) event.preventDefault(); });
}

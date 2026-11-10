/**
 * Keep a list's children in step with data without rebuilding it: existing rows are kept (their text updated in place
 * by `update`), new rows are inserted where they belong, rows whose key went away are removed. Rows are found by
 * their data-key attribute.
 */
export interface KeyedItem<T> { key: string; value: T }

export function syncKeyed<T>(list: HTMLElement, items: KeyedItem<T>[], build: (value: T, key: string) => HTMLElement, update: (el: HTMLElement, value: T) => void): void {
  const existing = new Map<string, HTMLElement>()
  for (const child of Array.from(list.children) as HTMLElement[]) {
    const key = child.dataset['key']
    if (key !== undefined) existing.set(key, child)
  }
  const wanted = new Set(items.map((i) => i.key))
  for (const [key, el] of existing) if (!wanted.has(key)) el.remove()
  let previous: HTMLElement | null = null
  for (const item of items) {
    let el = existing.get(item.key)
    if (!el) {
      el = build(item.value, item.key)
      el.dataset['key'] = item.key
    } else {
      update(el, item.value)
    }
    const expected: Element | null = previous ? previous.nextElementSibling : list.firstElementChild
    if (expected !== el) list.insertBefore(el, expected)
    previous = el
  }
}

/** Set text only when it changed (no needless mutation). */
export function setText(el: Element | null | undefined, text: string): void {
  if (el && el.textContent !== text) el.textContent = text
}

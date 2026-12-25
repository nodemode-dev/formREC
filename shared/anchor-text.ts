export interface AnchorText { path: string; line?: number; endLine?: number; symbol?: string; note?: string }

/**
 * A code anchor typed by a person: "path", "path:12", "path:12-30",
 * "path#symbol", optionally followed by " -- note". The studio's Code box
 * asks it before a mark is made, the server when the take is saved.
 */
export function parseAnchorText(text: string): AnchorText | undefined {
  const [ref = '', ...noteParts] = text.trim().split(/\s+--\s+/)
  const note = noteParts.join(' -- ').trim() || undefined
  const match = /^([^#:\s][^#:]*?)(?::(\d+)(?:-(\d+))?|#([A-Za-z_$][\w$.]*))?$/.exec(ref.trim())
  if (!match) return undefined
  const [, path, line, endLine, symbol] = match
  const anchor: AnchorText = {
    path: path!.trim(),
    ...(line ? { line: Number(line) } : {}),
    ...(endLine ? { endLine: Number(endLine) } : {}),
    ...(symbol ? { symbol } : {}),
    ...(note ? { note } : {}),
  }
  if (anchor.line === 0 || (anchor.endLine !== undefined && anchor.endLine < (anchor.line ?? 0))) return undefined
  return anchor
}

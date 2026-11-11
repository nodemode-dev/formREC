/**
 * The FormRec embed SDK (R4-77, R4-82): embed a shared recording in any page and listen to its player. A classic
 * script; documented in docs/integrations.md.
 *
 *   <script src="formrec-embed.js"></script>
 *   const player = FormRec.embed(document.querySelector('#demo'), { url: 'https://videos.example.com/<id>/' })
 *   player.on('play', (e) => ...); player.on('timeupdate', (e) => console.log(e.ms)); player.seek(30000)
 *   FormRec.autoEmbed({ base: 'https://videos.example.com/' })   // links to recordings become players
 *
 * The iframe keeps 16:9 by its own box (aspect-ratio), so the page does not move when it loads. Messages:
 * the player posts { source: 'formrec-player', event, ms, durationMs } to its parent; this script posts
 * { source: 'formrec-embed', command: 'play' | 'pause' | 'seek', ms } to the player. Only messages from the iframe's
 * own window and origin are read.
 */
;(() => {
  type Listener = (e: { event: string; ms: number; durationMs?: number }) => void
  interface EmbedOptions {
    url: string
    title?: string
    /** The player URL when it differs from url (default: url with embed=1). */
    embedUrl?: string
  }

  function playerUrl(o: EmbedOptions): URL {
    const u = new URL(o.embedUrl ?? o.url, location.href)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('FormRec.embed needs an http(s) link')
    if (!o.embedUrl) u.searchParams.set('embed', '1')
    return u
  }

  function embed(target: Element, o: EmbedOptions) {
    const src = playerUrl(o)
    const frame = document.createElement('iframe')
    frame.src = src.toString()
    frame.title = o.title ?? 'FormRec recording'
    frame.allow = 'fullscreen; picture-in-picture'
    frame.setAttribute('allowfullscreen', '')
    frame.setAttribute('loading', 'lazy')
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin')
    frame.style.cssText = 'display:block;width:100%;aspect-ratio:16/9;border:0'
    target.replaceChildren(frame)
    const listeners = new Map<string, Set<Listener>>()
    let ms = 0
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.contentWindow || e.origin !== src.origin) return
      const d = e.data as { source?: string; event?: string; ms?: number; durationMs?: number }
      if (!d || d.source !== 'formrec-player' || typeof d.event !== 'string') return
      if (typeof d.ms === 'number') ms = d.ms
      const payload = { event: d.event, ms, durationMs: d.durationMs }
      for (const l of listeners.get(d.event) ?? []) l(payload)
      for (const l of listeners.get('*') ?? []) l(payload)
    }
    window.addEventListener('message', onMessage)
    const post = (command: string, extra: Record<string, unknown> = {}) => frame.contentWindow?.postMessage({ source: 'formrec-embed', command, ...extra }, src.origin)
    return {
      frame,
      on(event: string, l: Listener) { const set = listeners.get(event) ?? new Set(); set.add(l); listeners.set(event, set); return () => set.delete(l) },
      play() { post('play') },
      pause() { post('pause') },
      seek(to: number) { post('seek', { ms: to }) },
      get ms() { return ms },
      destroy() { window.removeEventListener('message', onMessage); frame.remove() },
    }
  }

  /** Every <a href> under root that starts with base becomes a player in its place. */
  function autoEmbed(o: { base: string; root?: ParentNode }) {
    const base = new URL(o.base, location.href).toString()
    const made = []
    for (const a of Array.from((o.root ?? document).querySelectorAll<HTMLAnchorElement>('a[href]'))) {
      if (!a.href.startsWith(base) || a.dataset['formrecEmbedded'] !== undefined) continue
      const box = document.createElement('div')
      box.dataset['formrecEmbed'] = ''
      a.replaceWith(box)
      made.push(embed(box, { url: a.href, title: a.textContent ?? undefined }))
    }
    return made
  }

  const w = window as unknown as { FormRec?: Record<string, unknown> }
  w.FormRec = { ...(w.FormRec ?? {}), embed, autoEmbed, embedVersion: 1 }
})()

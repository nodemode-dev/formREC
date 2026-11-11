/**
 * What a viewer of a demo gets: the demo as the player reads it (visible steps only; a hidden step's words and
 * picture never leave the computer), the page that holds it (the share page /i/:shareId and the exported demo.html
 * are the same markup, one linking /s/ files and one inlining them), and the lookup of a step's picture by its fixed
 * name. The share listener (share/listener.ts) does the gates, then calls these.
 */
import { esc, jsonScript } from '../share/page.js'
import { visibleSteps, type Demo } from './model.js'

export interface ViewHotspot { x: number; y: number; width: number; height: number }
export interface ViewStep { id: string; title: string; text: string; image: string; hotspot?: ViewHotspot }
export interface ViewDemo {
  title: string
  picture: { width: number; height: number }
  steps: ViewStep[]
  end?: { title: string; text: string; cta?: { label: string; url: string } }
}

/** `3.webp` for interactive-3.webp: the name a viewer's page uses for a step's picture. */
export const publicName = (image: string): string => image.replace(/^interactive-/, '')
const PUBLIC_NAME = /^([1-9][0-9]?)\.(webp|png)$/

export function viewDemo(demo: Demo): ViewDemo {
  return {
    title: demo.title,
    picture: { width: demo.picture.width, height: demo.picture.height },
    steps: visibleSteps(demo).map((s) => ({ id: s.id, title: s.title, text: s.text, image: publicName(s.image), ...(s.hotspot ? { hotspot: s.hotspot } : {}) })),
    ...(demo.end ? { end: { title: demo.end.title, text: demo.end.text, ...(demo.end.cta ? { cta: demo.end.cta } : {}) } } : {}),
  }
}

/** The recording-folder file behind a public picture name, only for a step that is shown. */
export function pictureFor(demo: Demo, name: string): { file: string; mime: string } | undefined {
  if (!PUBLIC_NAME.test(name)) return undefined
  const step = visibleSteps(demo).find((s) => publicName(s.image) === name)
  return step ? { file: step.image, mime: step.image.endsWith('.png') ? 'image/png' : 'image/webp' } : undefined
}

export interface PageOptions {
  embed?: boolean
  /** Linked files (the share page): /s/ for the stylesheets and the script. */
  assets?: string
  /** Inlined files (the exported demo.html): the stylesheet text and the player's script text. */
  inline?: { css: string; js: string }
  /** Where the pictures are: '/s-api/<id>/interactive/' or 'img/'. */
  images: string
}

/** Text that sits in a style or script element must not be able to close it. */
function safeInline(text: string, tag: 'style' | 'script'): string {
  if (text.toLowerCase().includes(`</${tag}`)) throw new Error(`the ${tag} to inline contains a closing tag`)
  return text
}

export function renderPage(demo: Demo, opts: PageOptions): string {
  const view = viewDemo(demo)
  const { width, height } = view.picture
  const assets = opts.assets ?? '/s/'
  const head = opts.inline
    ? `<style>\n${safeInline(opts.inline.css, 'style')}\n</style>`
    : `<link rel="stylesheet" href="${assets}app.css">\n<link rel="stylesheet" href="${assets}interactive.css">\n<link rel="expect" href="#iv-end" blocking="render">`
  const script = opts.inline
    ? `<script type="module">\n${safeInline(opts.inline.js, 'script')}\n</script>`
    : `<script type="module" src="${assets}interactive-view.js"></script>`
  const mode = opts.embed ? 'embed' : 'network'
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${esc(view.title)}</title>
${head}
</head>
<body class="iv-body" data-mode="${mode}">
<header class="iv-head"><h1 class="iv-title" data-iv-page-title>${esc(view.title)}</h1></header>
<div class="iv" data-iv-root><div class="iv-stage"><svg class="iv-ratio" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true"></svg></div></div>
<script type="application/json" data-iv-boot>${jsonScript({ demo: view, images: opts.images, embed: Boolean(opts.embed) })}</script>
<i id="iv-end" hidden></i>
${script}
</body>
</html>
`
}

/** A page that says one thing (no demo built, not found), in the same shell. */
export function messagePage(title: string, text: string, assets = '/s/'): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="${assets}app.css">
<link rel="stylesheet" href="${assets}interactive.css">
</head>
<body class="iv-body" data-mode="network">
<header class="iv-head"><h1 class="iv-title">${esc(title)}</h1></header>
<p class="iv-callout-text">${esc(text)}</p>
</body>
</html>
`
}

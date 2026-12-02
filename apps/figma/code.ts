/// <reference path="./figma-subset.d.ts" />
/**
 * FormRec for Figma and FigJam: the plugin's main code (the sandbox that edits the canvas). ui.html is the window
 * (it lists recordings and loads pictures from the FormRec relay, which only the UI iframe may do); this file receives
 * what the UI fetched and puts it on the canvas.
 *
 * - "place": one frame per step in a row with auto layout (Figma: createFrame with layoutMode HORIZONTAL around a
 *   VERTICAL frame per step), each holding the step's picture as an image fill, its title and its timestamped link as
 *   text. FigJam has no frames: a section per step, laid out in a row by position.
 * - "link": the player link. FigJam: createLinkPreviewAsync, which embeds an oEmbed provider (FormRec's share pages
 *   advertise one). Figma: a text layer whose characters are a hyperlink.
 *
 * Compile with: npx tsc -p apps/figma   (plain tsc, no bundler; the result is code.js).
 */

const CARD_WIDTH = 480
const PAD = 16
const GAP = 24
const REGULAR: FigmaFont = { family: 'Inter', style: 'Regular' }
const BOLD: FigmaFont = { family: 'Inter', style: 'Bold' }
const STORAGE = 'formrec'

interface PlaceStep { index: number; title: string; atMs: number; link: string; bytes: Uint8Array }
type FromUi =
  | { type: 'save'; base: string; token: string }
  | { type: 'place'; title: string; url: string; steps: PlaceStep[] }
  | { type: 'link'; title: string; url: string }

figma.showUI(__html__, { width: 380, height: 560, themeColors: true, title: 'FormREC' })

void figma.clientStorage.getAsync(STORAGE).then((saved) => {
  const s = (saved ?? {}) as { base?: string; token?: string }
  figma.ui.postMessage({ type: 'init', base: s.base ?? '', token: s.token ?? '' })
})

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

async function text(characters: string, font: FigmaFont, size: number): Promise<FigmaText> {
  await figma.loadFontAsync(font)
  const node = figma.createText()
  node.fontName = font
  node.fontSize = size
  node.characters = characters
  return node
}

async function linkText(step: PlaceStep): Promise<FigmaText> {
  const label = `${clock(step.atMs)}  ${step.link}`
  const node = await text(label, REGULAR, 12)
  node.setRangeHyperlink(0, label.length, { type: 'URL', value: step.link })
  return node
}

async function picture(bytes: Uint8Array, width: number): Promise<FigmaRect> {
  const image = figma.createImage(bytes)
  const size = await image.getSizeAsync()
  const rect = figma.createRectangle()
  rect.name = 'Picture'
  rect.resize(width, Math.max(1, Math.round((width * size.height) / size.width)))
  rect.fills = [{ type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' }]
  return rect
}

/** Figma: a frame per step (vertical auto layout) inside one row frame (horizontal auto layout). */
async function placeFrames(title: string, steps: PlaceStep[]): Promise<FigmaNode> {
  const row = figma.createFrame()
  row.name = title
  row.fills = []
  row.layoutMode = 'HORIZONTAL'
  row.primaryAxisSizingMode = 'AUTO'
  row.counterAxisSizingMode = 'AUTO'
  row.itemSpacing = GAP
  for (const step of steps) {
    const card = figma.createFrame()
    card.name = `${String(step.index).padStart(2, '0')} ${step.title}`.slice(0, 80)
    card.resize(CARD_WIDTH, 100)
    card.layoutMode = 'VERTICAL'
    card.primaryAxisSizingMode = 'AUTO'
    card.counterAxisSizingMode = 'FIXED'
    card.itemSpacing = 12
    card.paddingTop = card.paddingBottom = card.paddingLeft = card.paddingRight = PAD
    card.cornerRadius = 8
    const pic = await picture(step.bytes, CARD_WIDTH - 2 * PAD)
    const heading = await text(step.title, BOLD, 16)
    heading.layoutAlign = 'STRETCH'
    heading.textAutoResize = 'HEIGHT'
    const link = await linkText(step)
    link.layoutAlign = 'STRETCH'
    link.textAutoResize = 'HEIGHT'
    for (const child of [pic, heading, link]) card.appendChild(child)
    row.appendChild(card)
  }
  return row
}

/** FigJam: a section per step, side by side. */
async function placeSections(steps: PlaceStep[]): Promise<FigmaNode[]> {
  const out: FigmaNode[] = []
  let left = 0
  for (const step of steps) {
    const section = figma.createSection()
    section.name = `${String(step.index).padStart(2, '0')} ${step.title}`.slice(0, 80)
    const pic = await picture(step.bytes, CARD_WIDTH - 2 * PAD)
    const heading = await text(step.title, BOLD, 16)
    const link = await linkText(step)
    section.resizeWithoutConstraints(CARD_WIDTH, pic.height + 2 * PAD + 90)
    section.appendChild(pic)
    section.appendChild(heading)
    section.appendChild(link)
    pic.x = PAD
    pic.y = PAD + 40
    heading.x = PAD
    heading.y = PAD + 40 + pic.height + 12
    link.x = PAD
    link.y = heading.y + 28
    section.x = figma.viewport.center.x + left
    section.y = figma.viewport.center.y
    left += CARD_WIDTH + GAP
    out.push(section)
  }
  return out
}

async function place(msg: Extract<FromUi, { type: 'place' }>): Promise<void> {
  const steps = msg.steps.slice(0, 100)
  if (steps.length === 0) throw new Error('This recording has no steps with a picture.')
  let made: FigmaNode[]
  if (figma.editorType === 'figjam') {
    made = await placeSections(steps)
  } else {
    const row = await placeFrames(msg.title, steps)
    row.x = figma.viewport.center.x - row.width / 2
    row.y = figma.viewport.center.y - row.height / 2
    figma.currentPage.appendChild(row)
    made = [row]
  }
  figma.currentPage.selection = made
  figma.viewport.scrollAndZoomIntoView(made)
  figma.notify(`Placed ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`)
}

async function insertLink(msg: Extract<FromUi, { type: 'link' }>): Promise<void> {
  if (figma.editorType === 'figjam') {
    const node = await figma.createLinkPreviewAsync(msg.url)
    node.x = figma.viewport.center.x
    node.y = figma.viewport.center.y
    figma.currentPage.selection = [node]
    figma.notify('Added the player link')
    return
  }
  const node = await text(msg.url, REGULAR, 14)
  node.setRangeHyperlink(0, msg.url.length, { type: 'URL', value: msg.url })
  node.name = msg.title.slice(0, 80)
  node.x = figma.viewport.center.x
  node.y = figma.viewport.center.y
  figma.currentPage.selection = [node]
  figma.notify('Added the player link')
}

figma.ui.onmessage = (raw: unknown) => {
  const msg = raw as FromUi
  const run = async (): Promise<void> => {
    if (msg.type === 'save') await figma.clientStorage.setAsync(STORAGE, { base: msg.base, token: msg.token })
    else if (msg.type === 'place') await place(msg)
    else if (msg.type === 'link') await insertLink(msg)
  }
  run().then(
    () => figma.ui.postMessage({ type: 'done', of: msg.type }),
    (error: unknown) => figma.ui.postMessage({ type: 'error', text: error instanceof Error ? error.message : String(error) }),
  )
}

/**
 * The part of Figma's plugin API that code.ts uses, declared here so the plugin compiles with plain tsc and no
 * install. Names and shapes are from https://developers.figma.com/docs/plugins/api/ . If you install
 * @figma/plugin-typings, delete this file and its reference in code.ts.
 */
declare const __html__: string

interface FigmaPaint { type: 'IMAGE' | 'SOLID'; imageHash?: string; scaleMode?: 'FILL' | 'FIT' | 'CROP' | 'TILE'; color?: { r: number; g: number; b: number } }
interface FigmaImage { hash: string; getSizeAsync(): Promise<{ width: number; height: number }> }
interface FigmaFont { family: string; style: string }

interface FigmaNode {
  name: string
  x: number
  y: number
  width: number
  height: number
  remove(): void
}
interface FigmaChildren extends FigmaNode { appendChild(child: FigmaNode): void }
interface FigmaRect extends FigmaNode { fills: FigmaPaint[]; resize(width: number, height: number): void; layoutAlign: 'STRETCH' | 'INHERIT' }
interface FigmaText extends FigmaNode {
  characters: string
  fontName: FigmaFont
  fontSize: number
  fills: FigmaPaint[]
  textAutoResize: 'NONE' | 'WIDTH_AND_HEIGHT' | 'HEIGHT' | 'TRUNCATE'
  layoutAlign: 'STRETCH' | 'INHERIT'
  resize(width: number, height: number): void
  setRangeHyperlink(start: number, end: number, value: { type: 'URL'; value: string } | null): void
}
interface FigmaFrame extends FigmaChildren {
  fills: FigmaPaint[]
  layoutMode: 'NONE' | 'HORIZONTAL' | 'VERTICAL'
  primaryAxisSizingMode: 'FIXED' | 'AUTO'
  counterAxisSizingMode: 'FIXED' | 'AUTO'
  itemSpacing: number
  paddingTop: number
  paddingRight: number
  paddingBottom: number
  paddingLeft: number
  cornerRadius: number
  resize(width: number, height: number): void
}
interface FigmaSection extends FigmaChildren { resizeWithoutConstraints(width: number, height: number): void }

interface FigmaPluginApi {
  editorType: 'figma' | 'figjam' | 'dev' | 'slides' | 'buzz'
  showUI(html: string, options?: { width?: number; height?: number; themeColors?: boolean; title?: string }): void
  ui: { postMessage(message: unknown): void; onmessage: ((message: unknown) => void) | undefined }
  clientStorage: { getAsync(key: string): Promise<unknown>; setAsync(key: string, value: unknown): Promise<void> }
  viewport: { center: { x: number; y: number }; scrollAndZoomIntoView(nodes: readonly FigmaNode[]): void }
  currentPage: { selection: readonly FigmaNode[]; appendChild(node: FigmaNode): void }
  createFrame(): FigmaFrame
  createSection(): FigmaSection
  createRectangle(): FigmaRect
  createText(): FigmaText
  createImage(data: Uint8Array): FigmaImage
  createLinkPreviewAsync(url: string): Promise<FigmaNode>
  loadFontAsync(font: FigmaFont): Promise<void>
  notify(message: string, options?: { timeout?: number; error?: boolean }): void
}
declare const figma: FigmaPluginApi

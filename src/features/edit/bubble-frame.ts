/**
 * The camera bubble's frame (ring, thick ring, glow, double; any colour) for an export, drawn as the player draws it
 * (web/styles/effects.css: box-shadow rings outside the bubble's box, which follow its corner radius).
 *
 * The frame is one FFmpeg source of a single picture, a transparent layer a little larger than the bubble, made with
 * `geq` from the distance to the bubble's rounded box, so there is no mask file and the same input always gives the
 * same pixels. media.ts pads the masked camera to the layer's size and lays the layer over it.
 *
 * Sizes follow the player: the rings are 3 px and the glow an 18 px blur over a 3 px spread at 1080p, scaled with the
 * picture's height.
 */
import type { FrameStyle } from '../../../shared/effects-layout.js'

export interface FrameBox { width: number; height: number; radius: number }
export interface FrameLayer {
  /** Pixels the layer extends beyond the bubble's box on every side (even). */
  margin: number
  /** A source node for -filter_complex that writes one transparent RGBA picture, to be labelled by the caller. */
  source: string
}

/** The player's ring unit (3 px at 1080p) for a picture of this height. */
export const frameUnit = (pictureHeight: number): number => Math.max(1, (3 * pictureHeight) / 1080)

const num = (v: number): string => (Math.round(v * 1000) / 1000).toString()

/** How far the frame reaches beyond the box, in units of `frameUnit`. */
const REACH: Record<Exclude<FrameStyle, 'none'>, number> = { ring: 1, thick: 2, double: 3, glow: 30 }

/** The layer for a frame style around a box, or undefined for no frame. `color` is #rrggbb. */
export function frameLayer(box: FrameBox, style: FrameStyle, color: string, pictureHeight: number): FrameLayer | undefined {
  if (style === 'none' || !/^#[0-9a-f]{6}$/i.test(color)) return undefined
  const u = frameUnit(pictureHeight)
  const reach = Math.ceil(REACH[style] * u) + 2
  const margin = reach + (reach % 2)
  const S = box.width + 2 * margin
  const T = box.height + 2 * margin
  const R = Math.max(0, Math.min(box.radius, Math.min(box.width, box.height) / 2))
  const hx = box.width / 2 - R
  const hy = box.height / 2 - R
  const qx = `(abs(X+0.5-${num(S / 2)})-${num(hx)})`
  const qy = `(abs(Y+0.5-${num(T / 2)})-${num(hy)})`
  // Distance outside the box (negative inside): round corners follow the radius, a square box keeps square corners.
  const D = R > 0
    ? `(hypot(max(${qx},0),max(${qy},0))+min(max(${qx},${qy}),0)-${num(R)})`
    : `max(${qx},${qy})`
  const band = (a: number, b: number): string => `clip(min(${D}-${num(a)},${num(b)}-${D})+0.5,0,1)`
  const r = parseInt(color.slice(1, 3), 16)
  const g = parseInt(color.slice(3, 5), 16)
  const b = parseInt(color.slice(5, 7), 16)
  let planes: string
  if (style === 'glow') {
    // box-shadow: 0 0 18px 3px: the box grown by the spread, blurred with sigma = blur / 2; the logistic curve stands
    // in for the Gaussian's edge (within 0.01) and is cut off inside the box, where the camera is.
    const sigma = 9 * (u / 3)
    const alpha = `255*clip(${D}+0.5,0,1)/(1+exp(1.702*(${D}-${num(u)})/${num(sigma)}))`
    planes = `r=${r}:g=${g}:b=${b}:a='${alpha}'`
  } else if (style === 'double') {
    // Two rings with a dark gap: 3 px of colour, 3 px of the veil (black at 0.45), 3 px of colour.
    const inner = band(0, u)
    const gap = band(u, 2 * u)
    const outer = band(2 * u, 3 * u)
    const pick = (c: number): string => `if(gte(${inner}+${outer},${gap}),${c},0)`
    planes = `r='${pick(r)}':g='${pick(g)}':b='${pick(b)}':a='255*min(1,${inner}+${outer}+0.45*${gap})'`
  } else {
    const width = style === 'thick' ? 2 * u : u
    planes = `r=${r}:g=${g}:b=${b}:a='255*${band(0, width)}'`
  }
  return { margin, source: `color=c=black@0:s=${S}x${T}:r=1:d=1,format=gbrap,geq=${planes}` }
}

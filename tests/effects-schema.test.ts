/** The camera bubble's layout: the effects.json schema, its geometry, and the client's copy of both. */
import { describe, expect, it } from 'vitest'
import {
  applyPatch, bubbleRadius, bubbleRect, defaultEffects, EffectsPatchSchema, EffectsSchema, normalizeSpans, spanAt, SIZE_STEPS,
  type Bubble,
} from '../src/features/effects/schema.js'
import * as client from '../web/src/effects-layout.js'

const NOW = new Date('2026-11-10T12:00:00Z')

describe('effects.json schema', () => {
  it('accepts the defaults and a full layout, rejects what does not fit', () => {
    expect(EffectsSchema.parse(defaultEffects(NOW)).bubble.shape).toBe('circle')
    const full = {
      effects: 1,
      bubble: { shape: 'portrait', size: 5, position: { x: 0.3, y: 0.7 }, frame: { style: 'glow', color: '#ff8800' } },
      spans: [{ startMs: 0, endMs: 1000, mode: 'hidden' }, { startMs: 2000, endMs: 3000, mode: 'fill' }],
      avatar: { kind: 'initials', text: 'AL', color: '#123456' },
      capture: { source: 'camera', mirror: true, filter: 'vivid', touchUp: 0.4, autoLight: true, background: 'blur', segmentation: 'builtin', noiseSuppression: true, strongNoiseFilter: false },
      updatedAt: NOW.toISOString(),
    }
    expect(EffectsSchema.parse(full)).toEqual(full)
    const bad = (patch: Record<string, unknown>) => EffectsSchema.safeParse({ ...full, ...patch }).success
    expect(bad({ bubble: { ...full.bubble, size: 6 } })).toBe(false)
    expect(bad({ bubble: { ...full.bubble, shape: 'hexagon' } })).toBe(false)
    expect(bad({ bubble: { ...full.bubble, position: { x: 1.5, y: 0 } } })).toBe(false)
    expect(bad({ bubble: { ...full.bubble, frame: { style: 'ring', color: 'red' } } })).toBe(false)
    expect(bad({ spans: [{ startMs: 5, endMs: 5, mode: 'fill' }] })).toBe(false)
    expect(bad({ avatar: { kind: 'initials', text: '<b>', color: '#000000' } })).toBe(false)
    expect(bad({ avatar: { kind: 'image', file: '../../etc/passwd' } })).toBe(false)
    expect(bad({ extra: true })).toBe(false)
  })

  it('normalizes spans: sorted, same modes merged, a later span cuts an overlapping one short', () => {
    expect(normalizeSpans([
      { startMs: 5000, endMs: 6000, mode: 'fill' },
      { startMs: 0, endMs: 1000, mode: 'hidden' },
      { startMs: 500, endMs: 1500, mode: 'hidden' },
      { startMs: 5500, endMs: 7000, mode: 'hidden' },
    ])).toEqual([
      { startMs: 0, endMs: 1500, mode: 'hidden' },
      { startMs: 5000, endMs: 5500, mode: 'fill' },
      { startMs: 5500, endMs: 7000, mode: 'hidden' },
    ])
    expect(spanAt([{ startMs: 100, endMs: 200, mode: 'fill' }], 150)?.mode).toBe('fill')
    expect(spanAt([{ startMs: 100, endMs: 200, mode: 'fill' }], 200)).toBeUndefined()
  })

  it('merges a patch: bubble fields merge, spans replace, avatar null removes', () => {
    const start = applyPatch(defaultEffects(NOW), { avatar: { kind: 'initials', text: 'MK', color: '#000000' } }, NOW)
    const next = applyPatch(start, EffectsPatchSchema.parse({ bubble: { size: 1 }, spans: [{ startMs: 0, endMs: 10, mode: 'fill' }] }), NOW)
    expect(next.bubble).toEqual({ ...start.bubble, size: 1 })
    expect(next.avatar?.kind).toBe('initials')
    expect(applyPatch(next, { avatar: null }, NOW).avatar).toBeUndefined()
    expect(EffectsPatchSchema.safeParse({ bubble: { colour: 'x' } }).success).toBe(false)
  })
})

describe('bubble geometry', () => {
  const bubble = (b: Partial<Bubble>): Bubble => ({ shape: 'circle', size: 3, position: { corner: 'bottom-right' }, frame: { style: 'ring', color: '#ffffff' }, ...b })

  it('puts a corner bubble a margin from the edges, at the size step', () => {
    expect(bubbleRect(bubble({}), 1920, 1080)).toEqual({ x: 1920 - 48 - 384, y: 1080 - 48 - 384, width: 384, height: 384 })
    expect(bubbleRect(bubble({ position: { corner: 'top-left' }, size: 1 }), 1920, 1080)).toEqual({ x: 48, y: 48, width: 230, height: 230 })
    expect(bubbleRect(bubble({ shape: 'portrait', size: 5 }), 1000, 1000).height).toBe(Math.round(340 * 4 / 3))
    expect(SIZE_STEPS).toHaveLength(5)
  })

  it('centres a dragged bubble on its spot and keeps it inside the picture', () => {
    expect(bubbleRect(bubble({ position: { x: 0.5, y: 0.5 } }), 1000, 500)).toEqual({ x: 400, y: 150, width: 200, height: 200 })
    expect(bubbleRect(bubble({ position: { x: 0, y: 1 } }), 1000, 500)).toEqual({ x: 0, y: 300, width: 200, height: 200 })
    expect(bubbleRadius(bubble({}), 200)).toBe(100)
    expect(bubbleRadius(bubble({ shape: 'square' }), 200)).toBe(0)
  })

  it('is the same geometry on the client', () => {
    for (const shape of client.SHAPES) for (let size = 1; size <= 5; size += 1) {
      for (const position of [...client.CORNERS.map((corner) => ({ corner })), { x: 0.2, y: 0.9 }, { x: 0.7, y: 0.1 }]) {
        const b = bubble({ shape, size, position })
        expect(client.bubbleRect(b, 1280, 720)).toEqual(bubbleRect(b, 1280, 720))
      }
    }
    expect(client.SIZE_STEPS).toEqual(SIZE_STEPS)
  })
})

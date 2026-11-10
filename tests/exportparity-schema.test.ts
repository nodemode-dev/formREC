/** The landscape shape's geometry and schema, and the text fade-in of the shared opacity (rows R1-15, R2-13). */
import { describe, expect, it } from 'vitest'
import { bubbleRadius, bubbleRect, defaultEffects, EffectsSchema, EffectsPatchSchema, LANDSCAPE_SIZE_STEPS, SIZE_STEPS, SHAPES } from '../src/features/effects/schema.js'
import { SHAPES as CLIENT_SHAPES, parsePrefs } from '../shared/effects-layout.js'
import { alpha, type Item } from '../shared/annotate-math.js'
import { toPatch } from '../src/features/effects/index.js'

const landscape = (size: number) => ({ shape: 'landscape' as const, size, position: { corner: 'bottom-right' as const }, frame: { style: 'ring' as const, color: '#ffffff' } })

describe('the landscape bubble', () => {
  it('is a shape on the server and on the client, in the schema and in the patch', () => {
    expect([...SHAPES]).toEqual([...CLIENT_SHAPES])
    expect(SHAPES).toContain('landscape')
    expect(EffectsSchema.parse({ ...defaultEffects(), bubble: landscape(2) }).bubble.shape).toBe('landscape')
    expect(EffectsPatchSchema.parse({ bubble: { shape: 'landscape' } }).bubble?.shape).toBe('landscape')
    expect(toPatch({ shape: 'landscape' }).bubble?.shape).toBe('landscape')
    expect(() => EffectsPatchSchema.parse({ bubble: { shape: 'wide' } })).toThrow()
    expect(parsePrefs(JSON.stringify({ bubble: { shape: 'landscape' } })).bubble.shape).toBe('landscape')
  })

  it('is 16:9 at its own size steps, inside the picture, and rounded by 6 percent of its width', () => {
    for (const size of [1, 2, 3, 4, 5]) {
      const r = bubbleRect(landscape(size), 1920, 1080)
      expect(r.width).toBe(Math.round(1920 * LANDSCAPE_SIZE_STEPS[size - 1]!))
      expect(r.height).toBe(Math.round(r.width * 9 / 16))
      expect(r.x + r.width).toBeLessThanOrEqual(1920)
      expect(r.y + r.height).toBeLessThanOrEqual(1080)
      expect(LANDSCAPE_SIZE_STEPS[size - 1]!).toBeGreaterThan(SIZE_STEPS[size - 1]!)
      expect(bubbleRadius(landscape(size), r.width)).toBeCloseTo(r.width * 0.06)
    }
    // The other shapes keep their sizes.
    expect(bubbleRect({ ...landscape(3), shape: 'portrait' }, 1920, 1080).width).toBe(Math.round(1920 * SIZE_STEPS[2]!))
  })
})

describe('the opacity of a text callout', () => {
  const text = { id: 't', kind: 'text', x: 0, y: 0, text: 'x', color: '#ffffff', startMs: 1000, endMs: 4000, fadeMs: 1000 } as unknown as Item
  it('is 0 before the start, rises over the fade, holds, falls and is 0 after the end', () => {
    expect([500, 1000, 1500, 2000, 3000, 3500, 4000, 4500].map((ms) => alpha(text, ms))).toEqual([0, 0, 0.5, 1, 1, 0.5, 0, 0])
  })
  it('keeps other items fading out only, and an item with no fade at full opacity', () => {
    const box = { ...text, kind: 'box' } as unknown as Item
    expect(alpha(box, 1200)).toBe(1)
    expect(alpha(box, 3500)).toBe(0.5)
    expect(alpha({ ...text, fadeMs: 0 } as unknown as Item, 1001)).toBe(1)
  })
})

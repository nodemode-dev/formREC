/**
 * The high-quality capture (src/runner/capture.ts) keeps a clipped screenshot out of the video. The walkthrough
 * baseline takes page.screenshot({ clip }) while the screencast runs, Chromium draws just the clip for a moment and
 * sends that frame to the screencast too; in the video it was a zoomed flash that scene detection took for a page change.
 * Such a frame is dropped by its size, but one still reached the video on a Linux runner, so the runner also holds the
 * capture while it takes the picture (Screencast.during) and drops what was drawn meanwhile by the frame's own time.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { chromium, type Browser } from 'playwright'
import { drawnWhileHeld, ffmpegAvailable, HOLD_SLACK_MS, isPageFrame, Screencast } from '../src/runner/capture.js'
import { ffmpegPath } from '../src/studio/remux.js'
import { tempDir } from './helpers.js'

const withFfmpeg = ffmpegAvailable() ? it : it.skip
const W = 800
const H = 450

describe('which screencast frames are the page', () => {
  it('keeps a frame at the viewport size and drops one at a clip size', () => {
    expect(isPageFrame({ deviceWidth: 800, deviceHeight: 450 }, { width: 800, height: 450 })).toBe(true)
    expect(isPageFrame({ deviceWidth: 300, deviceHeight: 80 }, { width: 800, height: 450 })).toBe(false)
    expect(isPageFrame({ deviceWidth: 800, deviceHeight: 80 }, { width: 800, height: 450 })).toBe(false)
  })

  it('keeps every frame when there is no fixed viewport or no size in the metadata', () => {
    expect(isPageFrame({ deviceWidth: 300, deviceHeight: 80 }, null)).toBe(true)
    expect(isPageFrame({}, { width: 800, height: 450 })).toBe(true)
  })

  it('drops a frame drawn inside a held span, by the frame\'s own time, with the slack on either side', () => {
    const held = [{ from: 10_000, until: 10_050 }]
    expect(drawnWhileHeld({ timestamp: 10.02 }, held)).toBe(true)
    expect(drawnWhileHeld({ timestamp: (10_000 - HOLD_SLACK_MS) / 1000 }, held)).toBe(true)
    expect(drawnWhileHeld({ timestamp: (10_050 + HOLD_SLACK_MS) / 1000 }, held)).toBe(true)
    expect(drawnWhileHeld({ timestamp: (10_050 + HOLD_SLACK_MS + 1) / 1000 }, held)).toBe(false)
    expect(drawnWhileHeld({ timestamp: 9.5 }, held)).toBe(false)
    expect(drawnWhileHeld({}, held)).toBe(false)
    expect(drawnWhileHeld({ timestamp: 10.02 }, [])).toBe(false)
  })
})

describe('a clipped screenshot during a capture', () => {
  let browser: Browser
  beforeAll(async () => { browser = await chromium.launch() })
  afterAll(async () => { await browser?.close() })

  withFfmpeg('never reaches the video', async () => {
    const dir = await tempDir('formrec-screencast-')
    const file = path.join(dir, 'video.webm')
    const ctx = await browser.newContext({ viewport: { width: W, height: H } })
    const page = await ctx.newPage()
    // White above, black below; the clip is inside the black half, so a leaked clip frame is black from the top.
    await page.setContent('<body style="margin:0"><div style="height:225px;background:#fff"></div><div style="height:225px;background:#000"></div><div id="p" style="position:fixed;left:0;bottom:0;width:2px;height:2px;background:#000"></div></body>')
    // Something paints four times a second, as the runner's pulse does, so frames keep coming.
    await page.evaluate(() => { const p = document.getElementById('p')!; setInterval(() => { p.style.opacity = p.style.opacity === '0' ? '1' : '0' }, 250) })
    const cast = new Screencast({ file, width: W, height: H })
    try {
      await cast.follow(page)
      await page.waitForTimeout(400)
      for (let i = 0; i < 6; i++) {
        // As the runner takes the baseline's picture (headless.ts perform).
        await cast.during(() => page.screenshot({ clip: { x: 100, y: 300, width: 300, height: 80 }, type: 'png', animations: 'allow', caret: 'initial' }))
        await page.waitForTimeout(150)
      }
      await page.waitForTimeout(300)
      await cast.stop()
    } finally {
      await ctx.close()
    }
    // Every frame of the video, 80 by 45 in gray: the top rows stay white throughout.
    const raw = spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', 'scale=80:45,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 64 * 1024 * 1024 })
    expect(raw.status).toBe(0)
    const size = 80 * 45
    const frames = Math.floor(raw.stdout.length / size)
    expect(frames).toBeGreaterThan(20)
    const dark: number[] = []
    for (let f = 0; f < frames; f++) {
      let sum = 0
      for (let i = 0; i < 80 * 8; i++) sum += raw.stdout[f * size + i]!
      if (sum / (80 * 8) < 200) dark.push(f)
    }
    expect(dark, `frames whose top is not white: ${dark.join(', ')}`).toEqual([])
  }, 60_000)
})

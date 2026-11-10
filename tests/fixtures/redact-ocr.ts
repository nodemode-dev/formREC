/**
 * Test helper: the text Tesseract reads in the frames of a video, one string per sampled frame (whitespace squeezed, so
 * a test can look for a piece of a value). Uses the same OCR code the feature uses.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { findTesseract, ocrWords } from '../../src/features/redact/ocr.js'

export async function ocrFrames(video: string, fps: number): Promise<string[]> {
  const tesseract = await findTesseract()
  if (!tesseract) throw new Error('tesseract is required for this test')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'formrec-ocrtest-'))
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-i', video, '-vf', `fps=${fps}`, path.join(dir, 'f%03d.png')])
    const out: string[] = []
    for (const name of readdirSync(dir).sort()) {
      const words = await ocrWords(tesseract, path.join(dir, name))
      out.push(words.map((w) => w.text).join(' ').replace(/\s+/g, ' '))
    }
    return out
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

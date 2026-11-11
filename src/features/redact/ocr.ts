/**
 * Reading the text in a picture with Tesseract, a system tool FormRec calls and never ships: found at run time
 * (FORMREC_TESSERACT, else `tesseract` on the PATH), optional, with a plain message when it is missing. The words come
 * back with their boxes (Tesseract's TSV output) and are joined into lines by position, so the finder can read a card
 * number that Tesseract split into groups. Nothing read is kept or logged: callers get the words, use them, drop them.
 */
import { spawn } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export interface OcrWord {
  text: string
  left: number
  top: number
  width: number
  height: number
}

export interface OcrLine {
  /** The words joined with single spaces. */
  text: string
  words: OcrWord[]
  /** Where each word starts in `text`. */
  starts: number[]
}

export const TESSERACT_MISSING =
  'Tesseract (the program that reads text in pictures) was not found, so frames cannot be scanned. Install it (for example apt install tesseract-ocr, brew install tesseract, or the UB Mannheim build on Windows) or set FORMREC_TESSERACT to its path.'

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function findTesseract(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const named = env['FORMREC_TESSERACT']
  if (named) return (await executable(named)) ? named : undefined
  for (const dir of (env['PATH'] ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of os.platform() === 'win32' ? ['.exe'] : ['']) {
      const file = path.join(dir, `tesseract${ext}`)
      if (await executable(file)) return file
    }
  }
  return undefined
}

const OUTPUT_LIMIT = 8 * 1024 * 1024

/** Words in one picture (sparse text mode, which suits screens). Rejects after timeoutMs or when aborted. */
export function ocrWords(tesseract: string, image: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<OcrWord[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(tesseract, [image, 'stdout', '--psm', '11', '-l', 'eng', 'tsv'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, OMP_THREAD_LIMIT: '1' },
    })
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const finish = (error?: Error, words?: OcrWord[]): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(words ?? [])
    }
    const onAbort = (): void => {
      child.kill('SIGKILL')
      finish(new Error('the scan was cancelled'))
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error('Tesseract took too long on a frame'))
    }, opts.timeoutMs ?? 60_000)
    if (opts.signal?.aborted) return onAbort()
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > OUTPUT_LIMIT) {
        child.kill('SIGKILL')
        finish(new Error('Tesseract printed more than expected'))
        return
      }
      chunks.push(chunk)
    })
    child.on('error', (error) => finish(new Error(`Tesseract could not start: ${error.message}`)))
    child.on('close', (code) => {
      if (code !== 0) return finish(new Error(`Tesseract failed (exit ${code})`))
      finish(undefined, parseTsv(Buffer.concat(chunks).toString('utf8')))
    })
  })
}

/** The word rows (level 5) of Tesseract's TSV, with a confidence of at least 0. */
export function parseTsv(tsv: string): OcrWord[] {
  const words: OcrWord[] = []
  for (const row of tsv.split('\n')) {
    const cols = row.split('\t')
    if (cols.length < 12 || cols[0] !== '5') continue
    const conf = Number(cols[10])
    const text = cols.slice(11).join('\t').trim()
    if (!text || !(conf >= 0)) continue
    const [left, top, width, height] = [Number(cols[6]), Number(cols[7]), Number(cols[8]), Number(cols[9])]
    if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue
    words.push({ text, left, top, width, height })
  }
  return words
}

/**
 * Words joined into lines by where they are: words whose vertical middles are close sit on one line, in left to right
 * order, and a gap wider than two heights starts a new line.
 */
export function linesOf(words: readonly OcrWord[]): OcrLine[] {
  const sorted = [...words].sort((a, b) => a.top + a.height / 2 - (b.top + b.height / 2))
  const rows: OcrWord[][] = []
  for (const w of sorted) {
    const mid = w.top + w.height / 2
    const row = rows.find((r) => {
      const last = r[r.length - 1]!
      const lastMid = last.top + last.height / 2
      return Math.abs(mid - lastMid) < Math.min(w.height, last.height) * 0.6
    })
    if (row) row.push(w)
    else rows.push([w])
  }
  const lines: OcrLine[] = []
  for (const row of rows) {
    row.sort((a, b) => a.left - b.left)
    let current: OcrWord[] = []
    const flush = (): void => {
      if (current.length === 0) return
      const starts: number[] = []
      let text = ''
      for (const w of current) {
        if (text) text += ' '
        starts.push(text.length)
        text += w.text
      }
      lines.push({ text, words: current, starts })
      current = []
    }
    for (const w of row) {
      const prev = current[current.length - 1]
      if (prev && w.left - (prev.left + prev.width) > Math.max(prev.height, w.height) * 2) flush()
      current.push(w)
    }
    flush()
  }
  return lines
}

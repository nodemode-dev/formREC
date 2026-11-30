/** Real media for the noise filter's tests: voiced bursts over white noise, written as WAV and muxed with FFmpeg. */
import { execFileSync, spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'

export const FFMPEG = process.env['FORMREC_FFMPEG'] || 'ffmpeg'

function random(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

/** Voiced bursts (140 Hz harmonic stack, half of every second) over white noise of the given amplitude. */
export function noisyVoice(rate: number, seconds: number, noise: number, seed = 5): Float32Array {
  const r = random(seed)
  const out = new Float32Array(Math.round(rate * seconds))
  for (let i = 0; i < out.length; i += 1) {
    const t = i / rate
    const frac = t % 1
    const env = frac < 0.5 ? Math.sin(Math.PI * (frac / 0.5)) : 0
    let v = 0
    for (let k = 1; k <= 12; k += 1) v += Math.sin(2 * Math.PI * 140 * k * t * (1 + 0.05 * Math.sin(2 * Math.PI * 3 * t))) / k
    out[i] = 0.25 * env * v + noise * (r() * 2 - 1)
  }
  return out
}

/** A 16-bit mono WAV file. */
export async function writeWav(file: string, samples: Float32Array, rate: number): Promise<void> {
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((v, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2))
  const head = Buffer.alloc(44)
  head.write('RIFF', 0)
  head.writeUInt32LE(36 + data.length, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(data.length, 40)
  await writeFile(file, Buffer.concat([head, data]))
}

/** A short WebM (VP8 and Vorbis) with a test picture and the noisy voice as its sound. */
export async function noisyWebm(dir: string, name: string, seconds = 6, noise = 0.085): Promise<string> {
  const wav = path.join(dir, `${name}.wav`)
  await writeWav(wav, noisyVoice(48000, seconds, noise), 48000)
  const out = path.join(dir, `${name}.webm`)
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=15:d=${seconds}`, '-i', wav, '-shortest', '-c:v', 'libvpx', '-b:v', '200k', '-c:a', 'libvorbis', out])
  return out
}

/** The noise floor of a file's sound in dB: FFmpeg astats "RMS trough", the quietest 50 ms window (the gaps between bursts). */
export function noiseFloorDb(file: string): number {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'astats=measure_perchannel=none:measure_overall=RMS_trough', '-f', 'null', '-'], { encoding: 'utf8' })
  // FFmpeg 8 prints the same measure as "RMS through dB"; earlier versions print "RMS trough dB".
  const m = /RMS th?rough dB: (-?[\d.]+|-inf)/.exec(r.stderr)
  if (!m) throw new Error(`astats gave no RMS trough for ${file}: ${r.stderr.slice(-300)}`)
  return m[1] === '-inf' ? -120 : Number(m[1])
}

export const db = (power: number): number => 10 * Math.log10(Math.max(1e-12, power))

export const power = (a: ArrayLike<number>, from: number, to: number): number => {
  let sum = 0
  for (let i = from; i < to; i += 1) sum += a[i]! * a[i]!
  return sum / Math.max(1, to - from)
}

/** The voiced half-second against the noise-only half-second of each whole second after the first, in dB (windows leave 100 ms at each edge for the delay). */
export function speechToNoise(signal: ArrayLike<number>, rate: number, seconds: number): { speech: number; noise: number; snr: number } {
  let speech = 0
  let noise = 0
  for (let s = 1; s < seconds; s += 1) {
    speech += power(signal, Math.floor((s + 0.1) * rate), Math.floor((s + 0.4) * rate))
    noise += power(signal, Math.floor((s + 0.6) * rate), Math.floor((s + 0.95) * rate))
  }
  return { speech: db(speech / (seconds - 1)), noise: db(noise / (seconds - 1)), snr: db(speech) - db(noise) }
}

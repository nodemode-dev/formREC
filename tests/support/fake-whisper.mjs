#!/usr/bin/env node
/*
 * A stand-in for whisper.cpp's whisper-cli (and, when its file name contains "stream", for whisper-stream), for tests.
 * It takes whisper-cli's real flags, logs its arguments (one JSON line per run, to $FAKE_WHISPER_LOG), prints the
 * `system_info:` line and the GPU back-ends' start-up lines the real binary prints to stderr, and writes the same JSON
 * `-oj` writes (examples/cli/cli.cpp output_json: systeminfo, model, params, result.language, and transcription entries
 * with timestamps and offsets in ms, text with a leading space, speaker_turn_next with -tdrz).
 *
 * What it "hears" is chosen by the length of the WAV it is given: $FAKE_WHISPER_SCRIPT is JSON
 * { "<whole seconds>": [{ "text": "...", "from": ms, "to": ms, "turn": bool }] }. The real binary reads the audio
 * before it prints system_info, and so does this one.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }

if (process.env.FAKE_WHISPER_LOG) appendFileSync(process.env.FAKE_WHISPER_LOG, `${JSON.stringify({ bin: path.basename(process.argv[1]), argv })}\n`)

const sysinfo = process.env.FAKE_WHISPER_SYSINFO ?? 'WHISPER : COREML = 0 | OPENVINO = 0 | CPU : SSE3 = 1 | SSSE3 = 1 | AVX = 1 | AVX2 = 1 | F16C = 1 | FMA = 1 | OPENMP = 1 | '
const extra = process.env.FAKE_WHISPER_STARTUP ? process.env.FAKE_WHISPER_STARTUP.split('|') : []

if (path.basename(process.argv[1]).includes('stream')) {
  // whisper-stream: redraws the line it is on with \r and ends a finished one with \n, until it is stopped.
  process.on('SIGTERM', () => process.exit(0))
  const lines = (process.env.FAKE_WHISPER_STREAM_LINES ?? 'Hello from the stream.|Second line.').split('|')
  let i = 0
  const tick = () => {
    if (i >= lines.length) return
    process.stdout.write(`\x1b[2K\r${lines[i].slice(0, 5)}`)
    process.stdout.write(`\x1b[2K\r${lines[i]}\n`)
    i += 1
  }
  tick()
  setInterval(tick, 150)
} else {
  const modelFile = value('-m')
  const wav = value('-f')
  if (!modelFile || !existsSync(modelFile)) { process.stderr.write(`error: failed to open '${modelFile}'\n`); process.exit(3) }
  for (const line of extra) process.stderr.write(`${line}\n`)
  if (!wav || !existsSync(wav)) { process.stderr.write(`error: failed to read audio file '${wav}'\n`); process.exit(2) }
  const head = readFileSync(wav).subarray(0, 4).toString()
  if (head !== 'RIFF') { process.stderr.write('error: not a wav\n'); process.exit(4) }
  const seconds = Math.round((statSync(wav).size - 44) / 32000)
  process.stderr.write(`\nsystem_info: n_threads = ${value('-t') ?? '4'} / 8 | ${sysinfo}\n`)
  process.stderr.write('whisper_print_progress_callback: progress = 50%\n')
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_WHISPER_DELAY_MS ?? 0)))
  const script = JSON.parse(process.env.FAKE_WHISPER_SCRIPT ?? '{}')
  const segments = script[String(seconds)] ?? [{ text: `Heard ${seconds} seconds.`, from: 0, to: seconds * 1000 }]
  const wordLevel = flag('-ml') && !flag('-tdrz')
  const entries = []
  for (const s of segments) {
    if (!wordLevel) { entries.push({ from: s.from, to: s.to, text: ` ${s.text}`, turn: Boolean(s.turn) }); continue }
    const words = s.text.split(/\s+/)
    const step = (s.to - s.from) / words.length
    words.forEach((w, k) => entries.push({ from: Math.round(s.from + k * step), to: Math.round(s.from + (k + 1) * step), text: ` ${w}`, turn: false }))
  }
  const ts = (ms) => new Date(ms).toISOString().slice(11, 23).replace('.', ',')
  const language = flag('-tr') ? 'en' : (value('-l') && value('-l') !== 'auto' ? value('-l') : process.env.FAKE_WHISPER_DETECTED ?? 'en')
  const json = {
    systeminfo: sysinfo,
    model: { type: 'tiny', multilingual: !path.basename(modelFile).includes('.en'), vocab: 51865 },
    params: { model: modelFile, language: value('-l') ?? 'en', translate: flag('-tr') },
    result: { language },
    transcription: entries.map((e) => ({
      timestamps: { from: ts(e.from), to: ts(e.to) },
      offsets: { from: e.from, to: e.to },
      text: e.text,
      ...(flag('-tdrz') ? { speaker_turn_next: e.turn } : {}),
    })),
  }
  const out = value('-of')
  if (out && flag('-oj')) writeFileSync(`${out}.json`, JSON.stringify(json, null, 2))
}

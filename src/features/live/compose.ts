/**
 * The one feed a live stream sends: what the player would show, as FFmpeg arguments. The picture is edit's own graph
 * (`buildGraph`, the one exports use: the screen with the camera bubble placed by effects' layout, its shape, size,
 * corner and frame, or the camera alone), with the take's tracks as pipes instead of files. The sound is every
 * microphone mixed. The encode is H.264 and AAC in MPEG-TS on stdout, which `stream.ts` hands to one FFmpeg per
 * destination (stream copy), so the picture is composed and encoded once however many destinations there are.
 */
import type { SessionTrack } from '../../model/session.js'
import type { TrackFormat } from '../../model/recording.js'
import { buildGraph, type SourceSpec } from '../edit/media.js'
import type { Bubble } from '../edit/adapters.js'
import { originalState } from '../edit/schema.js'

export const HEIGHTS = [360, 480, 720, 1080] as const
export type LiveHeight = (typeof HEIGHTS)[number]

/** Output size and bitrates for a picture height (16:9, even sizes). */
export function outputFor(height: LiveHeight): { width: number; height: number; videoKbps: number } {
  const width = Math.round((height * 16) / 9 / 2) * 2
  return { width, height, videoKbps: { 360: 800, 480: 1200, 720: 2500, 1080: 4500 }[height] }
}

/** Live is not an edit: a graph with room for the longest take. */
const LONGEST_MS = 24 * 3_600_000

export interface Inputs {
  screen?: SessionTrack
  camera?: SessionTrack
  mics: SessionTrack[]
}

/** The host's tracks that carry bytes, by role. Guests' tracks are not part of the feed. */
export function pickInputs(tracks: readonly SessionTrack[]): Inputs {
  const own = tracks.filter((t) => t.host && t.bytes > 0)
  return {
    screen: own.find((t) => t.kind === 'screen'),
    camera: own.find((t) => t.kind === 'camera'),
    mics: own.filter((t) => t.kind === 'mic'),
  }
}

export const hasFeed = (i: Inputs): boolean => Boolean(i.screen || i.camera || i.mics.length > 0)

/** A track's place in the arguments before the pipes are wired. */
const slot = (t: SessionTrack): string => `live-track:${t.id}`

/** The sources for edit's graph: the screen as the picture and the camera as its bubble, or the camera alone. */
export function sourceSpec(inputs: Inputs, bubble: Bubble): SourceSpec {
  const at = (t: SessionTrack) => ({ file: slot(t), offsetMs: Math.max(0, Math.round(t.takeOffsetMs ?? 0)) })
  const picture = inputs.screen ?? inputs.camera
  const showBubble = inputs.screen && inputs.camera && !bubble.hidden
  return {
    key: 'live',
    durationMs: LONGEST_MS,
    ...(picture ? { video: at(picture) } : {}),
    ...(showBubble ? { bubble: { ...at(inputs.camera!), shape: bubble } } : {}),
    audios: inputs.mics.map(at),
  }
}

export interface Composition {
  /** FFmpeg arguments, ending with the MPEG-TS output on stdout. */
  args: string[]
  /** Which track each extra pipe (stdio index 3 and up, in this order) carries. */
  pipes: SessionTrack[]
}

/** Input options for a live pipe: read at the pace of the media, find the streams quickly (not after twenty frames, which a still screen takes twenty seconds to give). */
const pipeOptions = (format: TrackFormat): string[] => ['-re', '-thread_queue_size', '512', '-analyzeduration', '1000000', '-probesize', '2000000', '-fpsprobesize', '0', '-f', format === 'mp4' ? 'mov' : 'matroska']

/**
 * The arguments for one composition. `bubble` is the effects layout of the take. Edit's graph reads files with only the
 * file protocol allowed; here each file name is a placeholder for a track, and is swapped for its pipe, with the
 * options a live input needs. The graph itself is used as it is.
 */
export function compose(inputs: Inputs, bubble: Bubble, height: LiveHeight): Composition {
  if (!hasFeed(inputs)) throw new Error('there is nothing recorded to stream yet')
  const out = outputFor(height)
  const graph = buildGraph({
    width: out.width,
    height: out.height,
    segments: [{ source: 'self', startMs: 0, endMs: LONGEST_MS }],
    sources: new Map([['live', sourceSpec(inputs, bubble)]]),
    selfKey: 'live',
    state: originalState(LONGEST_MS),
    folder: '.',
    want: { video: true, audio: true },
  })
  const tracks = [inputs.screen ?? inputs.camera, inputs.screen && inputs.camera && !bubble.hidden ? inputs.camera : undefined, ...inputs.mics].filter((t): t is SessionTrack => t !== undefined)
  const pipes: SessionTrack[] = []
  const args: string[] = []
  const g = graph.args
  for (let i = 0; i < g.length; i += 1) {
    const a = g[i]!
    if (a === '-protocol_whitelist' && g[i + 1] === 'file' && g[i + 2] === '-i') {
      const track = tracks.find((x) => slot(x) === g[i + 3])
      if (!track) throw new Error(`the graph reads an input that is not a track: ${g[i + 3]}`)
      pipes.push(track)
      args.push(...pipeOptions(track.format ?? 'webm'), '-i', `pipe:${2 + pipes.length}`)
      i += 3
    } else if (a === '-f' && g[i + 1] === 'lavfi') {
      args.push('-re')
      args.push(a)
    } else args.push(a)
  }
  const kbps = out.videoKbps
  return {
    pipes,
    args: [
      '-hide_banner', '-loglevel', 'warning', '-nostats',
      ...args,
      '-map', '[fv]', '-map', '[fa]',
      ...encodeArgs(kbps),
      '-f', 'mpegts', '-mpegts_flags', '+resend_headers', '-flush_packets', '1', 'pipe:1',
    ],
  }
}

/** H.264 and AAC as every producer of the feed encodes them (the composed picture and the paused slate alike). */
export function encodeArgs(kbps: number): string[] {
  return [
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
    '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-r', '30',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
  ]
}

// --- WebM and fragmented MP4 pieces, for starting a pipe again mid-take ---

/** The Matroska Cluster element's id: a cluster starts where a piece of the stream can begin. */
const CLUSTER = Buffer.from([0x1f, 0x43, 0xb6, 0x75])
/** A fragment of an MP4 starts with a moof box whose first child is the 16-byte mfhd: size, "moof", 00 00 00 10, "mfhd". */
const MOOF = Buffer.from('moof\0\0\0\x10mfhd', 'latin1')

/** Where the piece that can begin a stream starts in `data` (a WebM cluster, an MP4 fragment), or -1. */
export function clusterAt(data: Buffer, format: TrackFormat = 'webm'): number {
  if (format === 'webm') return data.indexOf(CLUSTER)
  const at = data.indexOf(MOOF)
  return at >= 4 ? at - 4 : -1
}

/** The bytes before the first piece (EBML header, segment, tracks; or ftyp and moov), or undefined when no piece is in `head`. */
export function initSegment(head: Buffer, format: TrackFormat = 'webm'): Buffer | undefined {
  const at = clusterAt(head, format)
  return at > 0 ? head.subarray(0, at) : undefined
}

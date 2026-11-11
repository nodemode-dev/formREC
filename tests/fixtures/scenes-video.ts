/**
 * A synthetic screen recording for the scene chapter tests, made with FFmpeg: three solid scenes of six seconds (cuts at
 * 6 s and 12 s), a headline drawn in each with drawtext, and a small white box that moves the whole time.
 */
import { execFileSync } from 'node:child_process'

const SCENES: [string, string, string][] = [
  ['lt(t,6)', '0x1f4e79', 'Alpha dashboard'],
  ['between(t,6,12)', '0xb03030', 'Beta settings'],
  ['gte(t,12)', '0x2e7a3a', 'Gamma report'],
]

export function syntheticVideo(file: string): void {
  const parts = SCENES.map(([when, color, text]) => `drawbox=x=0:y=0:w=640:h=360:color=${color}:t=fill:enable='${when}',drawtext=text='${text}':enable='${when}':fontsize=44:x=24:y=24:fontcolor=white`)
  const vf = [...parts, "drawbox=x='20+t*30':y=250:w=24:h=24:color=white:t=fill"].join(',')
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=25:d=18', '-vf', vf, '-c:v', 'libvpx', '-b:v', '400k', '-deadline', 'realtime', '-cpu-used', '8', file])
}

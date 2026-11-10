/**
 * Download MP4 (R3-28), edit's one exporter seen from the client: the current version's MP4, rendered first by edit's
 * export route when the version has none yet. The export control (export-control.ts) calls it from the player and
 * from library cards; `progress` is told the percent while it renders, and a failure throws.
 */
import { h } from './dom.js'
import { editApi, follow as followJob } from './edit-api.js'

export async function downloadMp4(id: string, src: (file: string) => string, progress: (percent: number) => void): Promise<void> {
  const info = await editApi.get(id)
  let file = info.outputs.map((o) => o.file).filter((f) => f.startsWith(`edit-v${info.current}-`) && f.endsWith('.mp4')).pop()
  if (!file) {
    const job = await followJob(await editApi.export(id, { format: 'mp4', height: 720 }), (j) => progress(j.percent))
    if (job.state !== 'done' || !job.file) throw new Error(job.error ?? 'The export failed.')
    file = job.file
  }
  h('a', { href: src(file), download: `${id}.mp4` }).click()
}

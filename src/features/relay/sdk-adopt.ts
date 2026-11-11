/**
 * A recording made through the recorder SDK on the relay reaches this computer's library: the sync pulls its change,
 * downloads the picture, saves the recording under the same id and writes its share with the relay's share id, then
 * publishes it like any other shared recording, so from then on this computer is the source of truth (it can edit,
 * unshare or delete it, and the next sync follows). Idempotent: a recording already here is not made twice, and one
 * that is here but not yet published is published.
 */
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Change } from '../../relay/changes.js'
import { IndexSchema, ShareSchema } from '../share/model.js'
import { readFeatureJson, writeFeatureJson, writeSidecar } from '../store.js'
import type { RelayClient } from './client.js'
import { publishRecording, type RelayEnv } from './publish.js'
import { readPublished } from './state.js'

export async function adoptSdkRecording(env: RelayEnv, client: RelayClient, c: Extract<Change, { type: 'sdk-recording' }>): Promise<void> {
  const { library, dataDir } = env
  const id = c.recordingId
  if (!(await library.exists(id))) {
    const data = await client.download(`/relay-api/recordings/${encodeURIComponent(id)}/files/${encodeURIComponent(c.recording.video)}`)
    const dir = await library.prepare(id)
    await writeFile(path.join(dir, c.recording.video), data, { mode: 0o600 })
    await library.save({
      formrec: 1, id, title: c.recording.title, summary: c.recording.summary, source: 'person', createdAt: c.recording.createdAt,
      mode: c.recording.mode, video: c.recording.video, durationMs: c.recording.durationMs, chapters: [],
    })
    await writeSidecar(library, id, 'share', ShareSchema, c.share)
    const index = (await readFeatureJson(dataDir, 'share', 'index', IndexSchema))?.shares ?? {}
    await writeFeatureJson(dataDir, 'share', 'index', IndexSchema, { shares: { ...index, [c.share.shareId]: id } })
  }
  if (!(await readPublished(dataDir)).items[id]) await publishRecording(env, id)
}

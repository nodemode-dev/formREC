/**
 * Opening a file in the documents feature, for its routes (File > Open, drop, import) and its MCP tool
 * (`formrec_import`) alike: a .frec package is documents' own; every video goes to the library's importer, the one
 * importer (importVideoFile in src/features/library/index.ts, which also converts WMV and AVI), so a picker upload,
 * a path and an agent's import make the same recording. `noteOpened` is the recent list and the activity log line.
 */
import { rm } from 'node:fs/promises'
import type { Recording } from '../../model/recording.js'
import { importVideoFile, type ImportHost } from '../library/index.js'
import { importType } from '../library/media.js'
import { logActivity } from '../workspace/activity.js'
import { importPackage, PackageError } from './package.js'
import { sniff, touchRecent } from './service.js'

export interface Opened { recording: Recording; kind: string; importedFrom?: string }

/** What a file is comes from its first bytes; the name only gives the title and, for a video, the container the library expects. */
export async function openAny(host: ImportHost, file: string, name: string, move: boolean): Promise<Opened> {
  const kind = await sniff(file)
  if (kind === 'package') {
    try {
      const done = await importPackage(host.library, file)
      return { ...done, kind }
    } finally {
      if (move) await rm(file, { force: true })
    }
  }
  const named = importType(name)
  const type = named ?? (kind === 'webm' ? 'webm' : kind === 'mp4' ? 'mp4' : undefined)
  if (!type) {
    if (move) await rm(file, { force: true })
    throw new PackageError('FormREC opens .frec packages and MP4, MOV, WebM, M4V, WMV or AVI videos; this file is none of them')
  }
  try {
    const done = await importVideoFile(host, file, named ? name : `${name}.${type}`)
    return { recording: done.recording, kind: type }
  } finally {
    if (move) await rm(file, { force: true })
  }
}

/** The recent list and the workspace's activity log, as the picker's import and File > Open write them. */
export async function noteOpened(host: ImportHost, id: string, detail: string, from?: string): Promise<void> {
  const now = host.now?.() ?? new Date()
  await touchRecent(host.library.dataDir, id, now, from)
  await logActivity(host.dataDir, { actor: 'owner', action: 'imported', target: id, detail }, now).catch(() => undefined)
}

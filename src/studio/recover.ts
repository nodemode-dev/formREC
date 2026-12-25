/**
 * Crash recovery (P-04, R1-56): a take that was never saved (the app quit, the tab crashed, the computer slept) is
 * closed at its last write and saved through the same path as the studio's Save (finish.ts). Nothing is ever deleted
 * here; discarding is its own explicit call (Sessions.discard).
 */
import type { Recording } from '../model/recording.js'
import { MAX_TAKE_MS } from '../model/session.js'
import type { CodebaseContext } from '../anchors/resolve.js'
import { takeDurationMs, finishSession } from './finish.js'
import { SessionError, type Sessions } from '../store/sessions.js'

export interface RecoverInput {
  title?: string
  summary?: string
}

export async function recoverSession(sessions: Sessions, id: string, input: RecoverInput = {}, codebase: CodebaseContext = {}, remux?: (file: string) => Promise<boolean>): Promise<Recording> {
  if (sessions.savingNow(id)) throw new SessionError(409, 'this take is being saved')
  // A crash in the middle of a save leaves 'saving': back to stopped, then closed like any other unsaved take.
  if ((await sessions.get(id)).state === 'saving' && !(await sessions.library.exists(id))) await sessions.abandonSave(id)
  await sessions.closeForRecovery(id)
  const session = await sessions.beginSave(id)
  let recording: Recording
  try {
    recording = await finishSession({
      session,
      details: { title: input.title?.trim() || session.title, summary: input.summary ?? '', durationMs: Math.min(MAX_TAKE_MS, takeDurationMs(session, sessions.now())), marks: [] },
      library: sessions.library,
      codebase,
      now: sessions.now(),
      ...(remux ? { remux } : {}),
    })
  } catch (error) {
    await sessions.abandonSave(id)
    throw error
  }
  await sessions.markSaved(id)
  return recording
}

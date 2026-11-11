/**
 * The notetaker's runs on this computer: start one (a link, a calendar meeting), watch its state, stop it, and what
 * happens after a run is saved (the recap, and the recap email when the person asked for it). Runs live in memory; what
 * a run recorded is the library's and the recording's meetings.json.
 */
import { randomBytes } from 'node:crypto'
import type { Browser } from 'playwright'
import type { FeatureContext } from '../types.js'
import { policy } from '../workspace/policy.js'
import { queueFor } from '../transcripts/index.js'
import { finish as finishTranscript, writeTranscript } from '../transcripts/store.js'
import { findWhisper } from '../transcripts/engine.js'
import { engineFor } from '../ai/index.js'
import { consentMessage } from './consent.js'
import { MeetingError } from './joiners.js'
import { emailRecap, makeRecap, type RecapDeps } from './recap.js'
import { httpsOrLoopback, runNotetaker, type NotetakerResult, type RunState } from './notetaker.js'
import { readSettings } from './settings.js'
import os from 'node:os'

export interface Run {
  id: string
  url: string
  title: string
  state: RunState
  detail: string
  startedAt: string
  meetingId?: string
  recording?: string
  error?: string
  ended?: NotetakerResult['ended']
  chatPosted?: boolean
  recapNote?: string
}

export class NotetakerDisabled extends Error {}

export function ownerName(): string {
  try { return os.userInfo().username || 'the host' } catch { return 'the host' }
}

export class Notetakers {
  private readonly runs = new Map<string, Run>()
  private readonly aborts = new Map<string, AbortController>()
  private readonly work = new Set<Promise<unknown>>()
  /** Tests give the notetaker their own browser and a quick poll. */
  testing: { browser?: Browser; pollMs?: number } = {}

  constructor(private readonly ctx: FeatureContext) {}

  list(): Run[] {
    return [...this.runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 30)
  }

  get(id: string): Run | undefined {
    return this.runs.get(id)
  }

  active(): Run[] {
    return this.list().filter((r) => !['saved', 'failed', 'stopped'].includes(r.state))
  }

  /** Resolves when every run started so far has finished (tests, and shutdown). */
  async idle(): Promise<void> {
    while (this.work.size) await Promise.allSettled([...this.work])
  }

  stopAll(): void {
    for (const a of this.aborts.values()) a.abort()
  }

  stop(id: string): boolean {
    const a = this.aborts.get(id)
    if (!a) return false
    a.abort()
    return true
  }

  /** Start a run. Throws NotetakerDisabled when the workspace policy turned the notetaker off, MeetingError for a bad link. */
  async start(input: { url: string; title?: string; meeting?: { id?: string; attendees?: string[]; organizer?: string; start?: string; end?: string } }): Promise<Run> {
    if (!(await policy(this.ctx.dataDir)).notetaker) throw new NotetakerDisabled('the workspace turned FormRec Notetaker off (Settings, Policies); an admin can turn it back on')
    const url = httpsOrLoopback(input.url).toString()
    if (this.active().some((r) => r.url === url)) throw new MeetingError('the notetaker is already in that meeting', 'setup')
    if (this.active().length >= 2) throw new MeetingError('two notetakers are already running; stop one first', 'setup')
    const settings = await readSettings(this.ctx.dataDir)
    const run: Run = { id: `nt-${randomBytes(4).toString('hex')}`, url, title: (input.title ?? '').trim().slice(0, 200) || 'Meeting', state: 'joining', detail: 'starting', startedAt: this.ctx.now().toISOString(), meetingId: input.meeting?.id }
    const ac = new AbortController()
    this.runs.set(run.id, run)
    this.aborts.set(run.id, ac)
    const job = this.go(run, ac, input, settings).finally(() => { this.aborts.delete(run.id); this.work.delete(job) })
    this.work.add(job)
    return run
  }

  private async go(run: Run, ac: AbortController, input: { meeting?: { id?: string; attendees?: string[]; organizer?: string; start?: string; end?: string } }, settings: Awaited<ReturnType<typeof readSettings>>): Promise<void> {
    const library = this.ctx.library
    const whisper = await findWhisper().catch(() => undefined)
    try {
      const result = await runNotetaker({
        library, url: run.url, title: run.title, name: settings.notetaker.name, headless: settings.notetaker.headless,
        admitMs: settings.notetaker.admitMinutes * 60_000, aloneMs: settings.notetaker.aloneSeconds * 1000, maxMs: settings.notetaker.maxMinutes * 60_000,
        consentMessage: settings.consent.postInChat ? consentMessage(settings.consent.message, ownerName()) : undefined,
        meeting: input.meeting, signal: ac.signal, now: this.ctx.now, browser: this.testing.browser, pollMs: this.testing.pollMs,
        onState: (state, detail) => { run.state = state; run.detail = detail ?? run.detail },
        transcribe: whisper ? (id) => { queueFor(library, this.ctx.dataDir).transcribe(id) } : undefined,
        stubTranscript: whisper ? undefined : async (id, rec) => {
          const segments = rec.chapters.filter((c) => c.say.trim()).map((c) => ({ startMs: c.startMs, endMs: Math.max(c.endMs, c.startMs + 1), text: c.say }))
          await writeTranscript(library, id, finishTranscript({ language: 'en', engine: 'meeting notes (no speech engine installed)', words: [], segments, edited: false, durationMs: rec.durationMs }))
        },
      })
      run.recording = result.recording.id
      run.ended = result.ended
      run.chatPosted = result.chatPosted
      run.state = ac.signal.aborted ? 'stopped' : 'saved'
      await this.after(run, settings)
    } catch (error) {
      run.state = ac.signal.aborted && !(error instanceof MeetingError && error.code === 'admit') ? 'stopped' : 'failed'
      run.error = (error as Error).message
    }
  }

  private recapDeps(): RecapDeps {
    return { library: this.ctx.library, dataDir: this.ctx.dataDir, ai: engineFor(this.ctx), now: this.ctx.now, playerLink: (id) => (this.ctx.port() ? `http://127.0.0.1:${this.ctx.port()}/#/f/${id}` : undefined) }
  }

  /** The recap (and the email, when asked for) after a saved meeting recording. */
  async after(run: Run, settings: Awaited<ReturnType<typeof readSettings>>): Promise<void> {
    if (!run.recording || !settings.recap.make) return
    try {
      await makeRecap(this.recapDeps(), run.recording)
      if (settings.recap.email) {
        const sent = await emailRecap(this.recapDeps(), run.recording)
        run.recapNote = sent.sent ? `recap emailed to ${sent.to.length} people` : sent.note
      }
    } catch (error) {
      run.recapNote = `the recap could not be made: ${(error as Error).message.split('\n')[0]}`
    }
  }

  recap(): RecapDeps {
    return this.recapDeps()
  }
}

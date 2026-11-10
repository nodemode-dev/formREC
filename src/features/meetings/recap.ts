/**
 * After a meeting: the AI recap as a document and the recap email.
 * - The recap is the ai feature's meeting notes (attendees, recap, highlights with times, action items) with a header,
 *   written to <recording>/meeting-recap.md (served to the player and the share page like any recording file) after the
 *   ai feature makes the summary, the tasks and the notes with the provider the person chose (local rules by default).
 * - The email goes through src/mail's sendMail when that module exists and is set up. src/mail is built separately, so
 *   this file reaches it only through `mailSeam`: it imports the module by name at run time, asks mailStatus(dataDir)
 *   whether a way to send is configured, and says plainly when it is not. Nothing is sent without the person's say
 *   (the recap.email setting, or the Email recap button).
 */
import path from 'node:path'
import { atomicWrite, type Library } from '../../store/library.js'
import type { Recording } from '../../model/recording.js'
import { readSidecar, writeSidecar } from '../store.js'
import type { AiEngine } from '../ai/engine.js'
import { MeetingFileSchema, type MeetingFile } from './meeting-file.js'

export const RECAP_FILE = 'meeting-recap.md'
export const RECAP_FILES = /^meeting-recap\.md$/

export interface RecapDeps { library: Library; dataDir: string; ai: Pick<AiEngine, 'generate' | 'read'>; now(): Date; playerLink?(id: string): string | undefined }

export function recapDocument(rec: Pick<Recording, 'title' | 'createdAt' | 'durationMs'>, meeting: MeetingFile | undefined, parts: { summary?: string; notes?: string; tasks?: string }, link?: string): string {
  const minutes = Math.max(1, Math.round(rec.durationMs / 60_000))
  const lines = [
    `# ${rec.title}: meeting recap`, '',
    `${rec.createdAt.slice(0, 10)}, ${minutes} min${meeting?.product ? `, ${meeting.product}` : ''}${meeting?.via === 'notetaker' ? `, recorded by ${meeting.notetakerName ?? 'FormRec Notetaker'}` : ''}.`,
  ]
  if (meeting?.attendees.length) lines.push('', `Attendees: ${meeting.attendees.join(', ')}`)
  if (link) lines.push('', `Recording: ${link}`)
  if (parts.notes?.trim()) lines.push('', parts.notes.trim().replace(/^# .*\n+/, ''))
  else {
    lines.push('', '## Summary', parts.summary?.trim() || 'No summary could be made from what was said.')
    lines.push('', '## Action items', parts.tasks?.trim() || 'No action items found in what was said.')
  }
  return `${lines.join('\n')}\n`
}

/** Make the recap document for a recording. Returns its text. */
export async function makeRecap(d: RecapDeps, id: string): Promise<string> {
  const rec = await d.library.get(id)
  if (!rec) throw new Error(`no recording ${id}`)
  const file = await d.ai.generate(id, ['summary', 'tasks', 'notes'])
  const meeting = await readSidecar(d.library, id, 'meetings', MeetingFileSchema)
  const text = recapDocument(rec, meeting, { summary: file.outputs.summary?.text, notes: file.outputs.notes?.text, tasks: file.outputs.tasks?.text }, d.playerLink?.(id))
  await atomicWrite(path.join(d.library.folder(id), RECAP_FILE), text)
  if (meeting) await writeSidecar(d.library, id, 'meetings', MeetingFileSchema, { ...meeting, recap: { ...meeting.recap, at: d.now().toISOString(), file: RECAP_FILE } })
  return text
}

// --- the mail seam ---

export interface MailMessage { to: string[]; subject: string; text: string; html?: string }
export interface MailModule {
  mailStatus(dataDir: string): Promise<unknown> | unknown
  sendMail(dataDir: string, message: MailMessage): Promise<{ id: string; via: string }>
}

let injected: MailModule | undefined | null = null

/** Tests (and nothing else) put a module in place of src/mail; null puts the real lookup back. */
export function setMailModule(module: MailModule | undefined | null): void {
  injected = module
}

/** The module is looked up by a name built at run time, so this file builds whether or not src/mail exists yet. */
const MAIL_MODULE = ['..', '..', 'mail', 'index.js'].join('/')

export type Mail = { ok: true; send(message: MailMessage): Promise<{ id: string; via: string }> } | { ok: false; reason: string }

/** Whether a way to send mail is configured: mailStatus' answer is read for `configured`, `ready` or a chosen `via`. */
export function mailConfigured(status: unknown): boolean {
  if (!status || typeof status !== 'object') return false
  const s = status as Record<string, unknown>
  return s['configured'] === true || s['ready'] === true || typeof s['via'] === 'string'
}

export async function mailSeam(dataDir: string): Promise<Mail> {
  let mod: MailModule | undefined = injected === null ? undefined : injected
  if (injected === null) {
    try {
      mod = (await import(/* @vite-ignore */ MAIL_MODULE)) as MailModule
    } catch {
      return { ok: false, reason: 'sending mail is not part of this build yet (src/mail is missing)' }
    }
  }
  if (!mod || typeof mod.sendMail !== 'function' || typeof mod.mailStatus !== 'function') return { ok: false, reason: 'mail is not available in this build' }
  const status = await Promise.resolve(mod.mailStatus(dataDir)).catch(() => undefined)
  if (!mailConfigured(status)) return { ok: false, reason: 'mail is not set up: add SMTP or a Gmail or Outlook sign-in in Settings, Mail' }
  return { ok: true, send: (message) => mod!.sendMail(dataDir, message) }
}

export interface EmailResult { sent: boolean; to: string[]; via?: string; note?: string }

/** Email the recap to the attendees (or `to`). Never throws: the reason is in the result. */
export async function emailRecap(d: RecapDeps, id: string, to?: string[]): Promise<EmailResult> {
  const rec = await d.library.get(id)
  const meeting = await readSidecar(d.library, id, 'meetings', MeetingFileSchema).catch(() => undefined)
  if (!rec || !meeting) return { sent: false, to: [], note: 'this recording is not a meeting recording' }
  const recipients = [...new Set((to ?? meeting.attendees).map((a) => a.trim().toLowerCase()).filter((a) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)))].slice(0, 100)
  if (recipients.length === 0) return { sent: false, to: [], note: 'the calendar did not list any attendee email addresses to send the recap to' }
  const mail = await mailSeam(d.dataDir)
  if (!mail.ok) return { sent: false, to: recipients, note: mail.reason }
  let text: string
  try {
    text = await (await import('node:fs/promises')).readFile(path.join(d.library.folder(id), RECAP_FILE), 'utf8')
  } catch {
    text = await makeRecap(d, id)
  }
  try {
    const sent = await mail.send({ to: recipients, subject: `Recap: ${rec.title}`, text })
    const fresh = (await readSidecar(d.library, id, 'meetings', MeetingFileSchema)) ?? meeting
    if (fresh.recap) await writeSidecar(d.library, id, 'meetings', MeetingFileSchema, { ...fresh, recap: { ...fresh.recap, emailed: { to: recipients, via: sent.via, at: d.now().toISOString() }, emailNote: undefined } })
    return { sent: true, to: recipients, via: sent.via }
  } catch (error) {
    return { sent: false, to: recipients, note: `the mail could not be sent: ${(error as Error).message.split('\n')[0]}` }
  }
}

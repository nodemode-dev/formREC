/**
 * The consent step. Recording other people is theirs to know about, so before FormRec records a call on this computer (and
 * when the notetaker joins) the person gets a notice, a ready-to-paste message for the meeting chat, and the app shows an
 * always-visible Recording indicator while it records. The wording is the person's own setting.
 */
import { DEFAULT_CONSENT_MESSAGE } from './settings.js'

export interface ConsentInfo {
  /** Show the notice before recording. */
  notice: boolean
  /** The message to paste in the meeting chat. */
  message: string
  /** What the notice tells the person, in order. */
  points: string[]
}

export function consentMessage(template: string, owner: string): string {
  const who = owner.trim() || 'the host'
  return (template.trim() || DEFAULT_CONSENT_MESSAGE).replaceAll('{owner}', who).slice(0, 1000)
}

export function consentInfo(settings: { consent: { notice: boolean; message: string } }, owner: string): ConsentInfo {
  return {
    notice: settings.consent.notice,
    message: consentMessage(settings.consent.message, owner),
    points: [
      'Tell everyone in the meeting that it is being recorded before you start. Some places require everyone to agree.',
      'FormREC records on this computer: the meeting window, the sound you hear, and your microphone. Nothing leaves it unless you share it.',
      'The Recording indicator stays on screen the whole time. Recording stops when the meeting ends or you leave.',
    ],
  }
}

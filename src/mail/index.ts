/**
 * Real email, sent from the person's own account with no middleman (R4-60). Other features call two functions:
 *
 *   mailStatus(dataDir)        { configured, via?, from?, ... } what is set up, never a secret
 *   sendMail(dataDir, message) { id, via }   message = { to: string[], subject, text, html?, attachments? }
 *                              attachments = { filename, contentType, content: Buffer, cid? }; with a cid the part is
 *                              inline and the html shows it as <img src="cid:...">
 *
 * Three transports, chosen in Settings, Email (settings.ts):
 *   smtp     smtp.ts on node:net and node:tls, the MIME message from mime.ts
 *   gmail    POST /gmail/v1/users/me/messages/send { raw: <base64url RFC 822 message> }, scope gmail.send
 *            https://developers.google.com/gmail/api/guides/sending
 *   outlook  POST /v1.0/me/sendMail { message: { subject, body: { contentType, content }, toRecipients, attachments },
 *            saveToSentItems }, answered 202 with no body, scope Mail.Send
 *            https://learn.microsoft.com/en-us/graph/api/user-sendmail
 *            Graph's JSON message has one body: the html when there is one, else the text; attachments are
 *            fileAttachment objects with isInline and contentId for inline images, each under 3 MB.
 * Gmail and Outlook sign in with oauth.ts. An error says what the provider answered; it never carries a secret.
 */
import os from 'node:os'
import { accessToken, OAuthError } from './oauth.js'
import { addressOf, buildMessage, MailFormatError, type MailMessage } from './mime.js'
import { endpoints, httpCall, MailHttpError, reasonOf } from './http.js'
import { fromAddress, isReady, readMailSettings, redact, type Via } from './settings.js'
import { smtpSend, SmtpError } from './smtp.js'

export type { MailAttachment, MailMessage } from './mime.js'
export type { Via } from './settings.js'

export class MailError extends Error {}

export interface MailStatus {
  configured: boolean
  via?: Via
  from?: string
  /** Why mail is not ready, when a provider is chosen but incomplete. */
  problem?: string
  settings: ReturnType<typeof redact>
}

export async function mailStatus(dataDir: string): Promise<MailStatus> {
  const s = await readMailSettings(dataDir)
  const configured = isReady(s)
  const from = fromAddress(s)
  let problem: string | undefined
  if (!configured && s.provider !== 'none') {
    problem = s.provider === 'smtp'
      ? (s.smtp.host === '' ? 'enter the SMTP server' : 'enter a From address (or an SMTP user name that is an address)')
      : (s[s.provider].clientId === '' ? `enter the ${s.provider === 'gmail' ? 'Google' : 'Microsoft'} OAuth client id` : `connect ${s.provider === 'gmail' ? 'Gmail' : 'Outlook'} to your account`)
  }
  return { configured, ...(configured ? { via: s.provider as Via } : {}), ...(from ? { from } : {}), ...(problem ? { problem } : {}), settings: redact(s) }
}

const MAX_ATTACHMENT_GRAPH = 3 * 1024 * 1024
const MAX_MESSAGE = 25 * 1024 * 1024

function domainOf(from: string | undefined): string | undefined {
  try {
    return from ? addressOf(from).split('@')[1] : undefined
  } catch {
    return undefined
  }
}

export async function sendMail(dataDir: string, message: MailMessage): Promise<{ id: string; via: Via }> {
  const s = await readMailSettings(dataDir)
  if (!isReady(s)) throw new MailError((await mailStatus(dataDir)).problem ?? 'email is not set up; choose SMTP, Gmail or Outlook in Settings, Email')
  const via = s.provider as Via
  try {
    const from = fromAddress(s)
    const built = buildMessage(message, { ...(from ? { from } : {}), ...(domainOf(from) ? { domain: domainOf(from) } : { domain: os.hostname() }) })
    if (built.data.length > MAX_MESSAGE) throw new MailError(`the message is ${Math.round(built.data.length / 1048576)} MB; at most 25 MB`)
    if (via === 'smtp') return { id: await sendSmtp(dataDir, built, message.to), via }
    if (via === 'gmail') return { id: await sendGmail(dataDir, built.data), via }
    return { id: await sendGraph(dataDir, message), via }
  } catch (error) {
    if (error instanceof MailError) throw error
    if (error instanceof SmtpError || error instanceof MailHttpError || error instanceof OAuthError || error instanceof MailFormatError) throw new MailError(error.message)
    throw error
  }
}

async function sendSmtp(dataDir: string, built: { id: string; data: Buffer }, to: string[]): Promise<string> {
  const s = await readMailSettings(dataDir)
  const from = fromAddress(s)
  if (!from) throw new MailError('enter a From address in Settings, Email')
  await smtpSend({
    host: s.smtp.host, port: s.smtp.port, security: s.smtp.security, ca: s.smtp.ca || undefined, hostname: os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'localhost',
    ...(s.smtp.user ? { auth: { user: s.smtp.user, password: s.smtp.password, method: s.smtp.auth } } : {}),
  }, { from, to, data: built.data })
  return built.id
}

async function sendGmail(dataDir: string, raw: Buffer): Promise<string> {
  const token = await accessToken(dataDir, 'gmail')
  const res = await httpCall('Gmail', `${endpoints().gmailApi}/gmail/v1/users/me/messages/send`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ raw: raw.toString('base64url') }),
  })
  if (res.status < 200 || res.status >= 300) throw new MailError(`Gmail answered ${res.status}${reasonOf(res.json) ? `: ${reasonOf(res.json)}` : ''}`)
  const id = res.json?.['id']
  return typeof id === 'string' ? id : 'gmail'
}

async function sendGraph(dataDir: string, message: MailMessage): Promise<string> {
  for (const a of message.attachments ?? []) {
    if (a.content.length >= MAX_ATTACHMENT_GRAPH) throw new MailError(`${a.filename} is over 3 MB; Outlook (Microsoft Graph) takes attachments under 3 MB in one message`)
  }
  const token = await accessToken(dataDir, 'outlook')
  const body = {
    message: {
      subject: message.subject.replace(/[\r\n]+/g, ' '),
      body: { contentType: message.html !== undefined ? 'HTML' : 'Text', content: message.html ?? message.text },
      toRecipients: message.to.map((t) => ({ emailAddress: { address: addressOf(t) } })),
      ...((message.attachments ?? []).length > 0
        ? {
            attachments: (message.attachments ?? []).map((a) => ({
              '@odata.type': '#microsoft.graph.fileAttachment',
              name: a.filename,
              contentType: a.contentType,
              contentBytes: a.content.toString('base64'),
              isInline: Boolean(a.cid),
              ...(a.cid ? { contentId: a.cid } : {}),
            })),
          }
        : {}),
    },
    saveToSentItems: true,
  }
  const res = await httpCall('Outlook', `${endpoints().graphApi}/v1.0/me/sendMail`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status !== 202) throw new MailError(`Outlook answered ${res.status}${reasonOf(res.json) ? `: ${reasonOf(res.json)}` : ''}`)
  return `outlook-${Date.now().toString(36)}`
}

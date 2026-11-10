/**
 * The mail core against a real SMTP server written with node:net and node:tls (tests/mail-helpers.ts): the dialogue
 * (EHLO, STARTTLS, AUTH PLAIN / LOGIN / XOAUTH2, MAIL, RCPT, DATA, QUIT), certificate checks, and the MIME that
 * arrives: multipart/alternative with an inline GIF by Content-ID, an attachment, encoded subjects, dot-stuffing and
 * line lengths.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { loadTls } from '../src/guests/tls.js'
import { mailStatus, sendMail, MailError } from '../src/mail/index.js'
import { buildMessage, encodeWords, fold, quotedPrintable, MailFormatError } from '../src/mail/mime.js'
import { dotStuff, smtpSend, xoauth2 } from '../src/mail/smtp.js'
import { writeMailSettings, readMailSettings, MailSettingsSchema } from '../src/mail/settings.js'
import { decodeWords, find, parseMime, startSmtp, type SmtpServer } from './mail-helpers.js'
import { tempDir } from './helpers.js'

let cert: { key: string; cert: string }
// A GIF header with a 2x2 screen, enough to be recognised and shown inline.
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([2, 0, 2, 0, 0, 0, 0, 0x3b])])
const servers: SmtpServer[] = []

async function configure(dataDir: string, port: number, over: Record<string, unknown> = {}): Promise<void> {
  await writeMailSettings(dataDir, MailSettingsSchema.parse({
    provider: 'smtp', from: 'FormRec <me@example.com>',
    smtp: { host: '127.0.0.1', port, security: 'tls', user: 'me@example.com', password: 's3cret', ca: cert.cert, ...over },
  }))
}

async function server(opts: Parameters<typeof startSmtp>[0]): Promise<SmtpServer> {
  const s = await startSmtp(opts)
  servers.push(s)
  return s
}

beforeAll(async () => {
  const t = await loadTls(await tempDir('formrec-mail-cert-'), [])
  cert = { key: t.key, cert: t.cert }
})
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()))
})

describe('the SMTP client', () => {
  it('sends over implicit TLS with AUTH PLAIN: text and html, an inline GIF by Content-ID, an attachment, an encoded subject', async () => {
    const smtp = await server({ mode: 'tls', cert, authMethods: ['PLAIN', 'LOGIN'], user: 'me@example.com', password: 's3cret' })
    const dir = await tempDir('formrec-mail-smtp-')
    await configure(dir, smtp.port)
    expect(await mailStatus(dir)).toMatchObject({ configured: true, via: 'smtp', from: 'FormRec <me@example.com>' })
    const subject = 'Ana shared "Résumé du démo" ✓ 日本語 with you, and a long enough title to need more than one encoded word'
    const sent = await sendMail(dir, {
      to: ['Ana <ana@example.com>', 'bo@example.com'],
      subject,
      text: 'Hello\n.starts with a dot\n\nSee https://example.com/v/abc',
      html: '<p>Hello <img src="cid:gif1@formrec" width="2" height="2"></p>',
      attachments: [
        { filename: 'preview.gif', contentType: 'image/gif', content: GIF, cid: 'gif1@formrec' },
        { filename: 'notes é.txt', contentType: 'text/plain', content: Buffer.from('notes') },
      ],
    })
    expect(sent.via).toBe('smtp')
    expect(sent.id).toMatch(/@example\.com$/)

    // The dialogue.
    expect(smtp.commands.map((c) => c.split(' ')[0])).toEqual(['EHLO', 'AUTH', 'MAIL', 'RCPT', 'RCPT', 'DATA', 'QUIT'])
    expect(smtp.commands[1]).toBe('AUTH PLAIN')
    const got = smtp.messages[0]!
    expect(got).toMatchObject({ from: 'me@example.com', to: ['ana@example.com', 'bo@example.com'], secure: true, auth: { method: 'PLAIN', user: 'me@example.com', secret: 's3cret' } })

    // Dot-stuffing on the wire, undone in the message.
    expect(got.wire).toContain('\r\n..starts with a dot')
    expect(got.raw).toContain('\r\n.starts with a dot')

    // Headers.
    const mime = parseMime(got.raw)
    expect(mime.headers['from']).toBe('FormRec <me@example.com>')
    expect(mime.headers['to']).toBe('Ana <ana@example.com>, bo@example.com')
    expect(decodeWords(mime.headers['subject']!)).toBe(subject)
    expect(mime.headers['subject']).not.toMatch(/[^\x20-\x7e]/)
    expect(mime.headers['message-id']).toBe(`<${sent.id}>`)
    expect(mime.headers['date']).toMatch(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} \+0000$/)
    expect(mime.headers['mime-version']).toBe('1.0')

    // Structure: mixed [ alternative [ plain, related [ html, gif ] ], attachment ].
    expect(mime.type).toBe('multipart/mixed')
    expect(mime.parts.map((p) => p.type)).toEqual(['multipart/alternative', 'text/plain'])
    const alt = mime.parts[0]!
    expect(alt.parts.map((p) => p.type)).toEqual(['text/plain', 'multipart/related'])
    expect(alt.parts[0]!.body.toString('utf8')).toContain('.starts with a dot')
    const related = alt.parts[1]!
    expect(related.parts.map((p) => p.type)).toEqual(['text/html', 'image/gif'])
    expect(related.parts[0]!.body.toString('utf8')).toContain('cid:gif1@formrec')
    const inline = related.parts[1]!
    expect(inline.headers['content-id']).toBe('<gif1@formrec>')
    expect(inline.headers['content-disposition']).toMatch(/^inline;/)
    expect(inline.body.equals(GIF)).toBe(true)
    const attached = mime.parts[1]!
    expect(attached.headers['content-disposition']).toContain("filename*=UTF-8''notes%20%C3%A9.txt")
    expect(attached.body.toString()).toBe('notes')

    // No line of the message is longer than 998; headers and encoded bodies stay within 78.
    for (const line of got.wire.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998)
    for (const line of got.raw.split('\r\n\r\n')[0]!.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78)
  })

  it('upgrades with STARTTLS (certificate checked) and signs in with LOGIN', async () => {
    const smtp = await server({ mode: 'starttls', cert, authMethods: ['LOGIN'], user: 'me@example.com', password: 's3cret' })
    const dir = await tempDir('formrec-mail-starttls-')
    await configure(dir, smtp.port, { security: 'starttls' })
    await sendMail(dir, { to: ['ana@example.com'], subject: 'Plain', text: 'Just text' })
    expect(smtp.commands.map((c) => c.split(' ')[0])).toEqual(['EHLO', 'STARTTLS', 'EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'QUIT'])
    const got = smtp.messages[0]!
    expect(got.secure).toBe(true)
    expect(got.auth).toMatchObject({ method: 'LOGIN', user: 'me@example.com', secret: 's3cret' })
    expect(parseMime(got.raw).type).toBe('text/plain')
  })

  it('signs in with XOAUTH2 and answers a failure challenge with an empty line', async () => {
    const smtp = await server({ mode: 'tls', cert, authMethods: ['XOAUTH2'], token: 'good-token' })
    const opts = { host: '127.0.0.1', port: smtp.port, security: 'tls' as const, ca: cert.cert }
    const envelope = { from: 'me@example.com', to: ['ana@example.com'], data: Buffer.from('Subject: x\r\n\r\nbody\r\n') }
    await smtpSend({ ...opts, auth: { user: 'me@example.com', accessToken: 'good-token', method: 'xoauth2' } }, envelope)
    expect(smtp.messages[0]!.auth).toMatchObject({ method: 'XOAUTH2', user: 'me@example.com', secret: 'good-token' })
    await expect(smtpSend({ ...opts, auth: { user: 'me@example.com', accessToken: 'bad', method: 'auto' } }, envelope)).rejects.toThrow(/AUTH was refused: .*not accepted/)
    expect(Buffer.from(xoauth2('u', 't'), 'base64').toString()).toBe('user=u\u0001auth=Bearer t\u0001\u0001')
  })

  it('refuses what is not safe or not right', async () => {
    const dir = await tempDir('formrec-mail-refuse-')
    // A certificate the system does not trust, with no CA given.
    const untrusted = await server({ mode: 'tls', cert, authMethods: ['PLAIN'], user: 'me@example.com', password: 's3cret' })
    await configure(dir, untrusted.port, { ca: '' })
    await expect(sendMail(dir, { to: ['a@example.com'], subject: 's', text: 't' })).rejects.toThrow(/could not connect|certificate/i)
    expect(untrusted.messages).toHaveLength(0)
    // A server without STARTTLS: nothing is sent in the clear.
    const noTls = await server({ mode: 'starttls', cert, noStarttls: true, authMethods: ['PLAIN'], user: 'me@example.com', password: 's3cret' })
    await configure(dir, noTls.port, { security: 'starttls' })
    await expect(sendMail(dir, { to: ['a@example.com'], subject: 's', text: 't' })).rejects.toThrow(/does not offer STARTTLS/)
    expect(noTls.commands.some((c) => c.startsWith('AUTH') || c.startsWith('MAIL'))).toBe(false)
    // Wrong password, rejected recipient, message over the server's size.
    const plain = await server({ mode: 'plain', authMethods: ['PLAIN'], user: 'me@example.com', password: 's3cret', rejectRcpt: 'nobody@example.com', size: 400 })
    await configure(dir, plain.port, { security: 'none', password: 'wrong' })
    await expect(sendMail(dir, { to: ['a@example.com'], subject: 's', text: 't' })).rejects.toThrow(/AUTH was refused: .*invalid/)
    await configure(dir, plain.port, { security: 'none' })
    await expect(sendMail(dir, { to: ['nobody@example.com'], subject: 's', text: 't' })).rejects.toThrow(/RCPT was refused: .*No such user/)
    await expect(sendMail(dir, { to: ['a@example.com'], subject: 's', text: 'x'.repeat(2000) })).rejects.toThrow(/accepts at most 400/)
    // Unencrypted SMTP to another computer is not allowed at all.
    await expect(smtpSend({ host: 'mail.example.com', port: 25, security: 'none' }, { from: 'a@example.com', to: ['b@example.com'], data: Buffer.from('x\r\n') })).rejects.toThrow(/only to this computer/)
  })

  it('gives up on a server that never answers', async () => {
    const silent = await server({ mode: 'plain', silent: true })
    await expect(smtpSend({ host: '127.0.0.1', port: silent.port, security: 'none', timeoutMs: 300 }, { from: 'a@example.com', to: ['b@example.com'], data: Buffer.from('x\r\n') })).rejects.toThrow(/no answer from the server/)
  })

  it('says why mail is not ready, and keeps secrets out of the status and the API shape', async () => {
    const dir = await tempDir('formrec-mail-status-')
    expect(await mailStatus(dir)).toMatchObject({ configured: false })
    await expect(sendMail(dir, { to: ['a@example.com'], subject: 's', text: 't' })).rejects.toThrow(MailError)
    await writeMailSettings(dir, MailSettingsSchema.parse({ provider: 'smtp', smtp: { host: 'smtp.example.com', password: 'topsecret' } }))
    const status = await mailStatus(dir)
    expect(status.configured).toBe(false)
    expect(status.problem).toMatch(/From address/)
    expect(JSON.stringify(status)).not.toContain('topsecret')
    expect(status.settings.smtp.passwordSet).toBe(true)
    const file = path.join(dir, 'mail', 'settings.json')
    expect((await import('node:fs/promises').then((m) => m.stat(file))).mode & 0o777).toBe(0o600)
    expect((await readFile(file, 'utf8'))).toContain('topsecret')
    expect((await readMailSettings(dir)).smtp.password).toBe('topsecret')
  })
})

describe('MIME', () => {
  it('encodes words so no encoded word passes 75 characters or splits a character', () => {
    const encoded = encodeWords('日本語'.repeat(12))
    for (const word of encoded.split('\r\n ')) {
      expect(word.length).toBeLessThanOrEqual(75)
      expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/)
    }
    expect(decodeWords(encoded)).toBe('日本語'.repeat(12))
    expect(encodeWords('plain subject')).toBe('plain subject')
    expect(encodeWords('a\r\nBcc: evil@example.com')).toBe('a Bcc: evil@example.com')
  })

  it('folds long headers at spaces and never inside a word', () => {
    const folded = fold('To', Array.from({ length: 12 }, (_, i) => `person${i}@example.com,`).join(' ').slice(0, -1))
    for (const line of folded.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78)
    expect(folded.replace(/\r\n /g, ' ')).toContain('person11@example.com')
  })

  it('writes quoted-printable lines of at most 76 characters and keeps trailing spaces', () => {
    const qp = quotedPrintable(`${'x'.repeat(200)}\ncafé = 1 \nend`)
    for (const line of qp.split('\r\n')) expect(line.length).toBeLessThanOrEqual(76)
    expect(qp).toContain('caf=C3=A9 =3D 1=20\r\nend')
  })

  it('refuses a header injection and a bad address', () => {
    expect(() => buildMessage({ to: ['a@example.com>\r\nBcc: x@example.com'], subject: 's', text: 't' })).toThrow(MailFormatError)
    expect(() => buildMessage({ to: [], subject: 's', text: 't' })).toThrow(/recipient/)
    expect(() => buildMessage({ to: ['üser@example.com'], subject: 's', text: 't' })).toThrow(MailFormatError)
    const built = buildMessage({ to: ['a@example.com'], subject: 'x\r\nBcc: evil@example.com', text: 't' }, { from: 'me@example.com' })
    expect(built.data.toString()).not.toMatch(/^Bcc:/m)
  })

  it('dot-stuffs every line that starts with a dot and ends the data with CRLF.CRLF', () => {
    expect(dotStuff(Buffer.from('.a\r\nb\r\n..c\r\n.\r\n')).toString()).toBe('..a\r\nb\r\n...c\r\n..\r\n.\r\n')
    expect(dotStuff(Buffer.from('no end')).toString()).toBe('no end\r\n.\r\n')
  })

  it('puts text only, text and html, and inline-only messages in the structure the standard asks for', () => {
    const type = (m: Parameters<typeof buildMessage>[0]) => parseMime(buildMessage(m).data.toString('latin1'))
    expect(type({ to: ['a@example.com'], subject: 's', text: 't' }).type).toBe('text/plain')
    const alt = type({ to: ['a@example.com'], subject: 's', text: 't', html: '<p>h</p>' })
    expect(alt.type).toBe('multipart/alternative')
    expect(find(alt, 'text/html')!.body.toString()).toBe('<p>h</p>')
    const rel = type({ to: ['a@example.com'], subject: 's', text: 't', html: '<img src="cid:x@y">', attachments: [{ filename: 'a.gif', contentType: 'image/gif', content: GIF, cid: 'x@y' }] })
    expect(rel.parts[1]!.type).toBe('multipart/related')
    expect(() => buildMessage({ to: ['a@example.com'], subject: 's', text: 't', attachments: [{ filename: 'a.gif', contentType: 'image/gif', content: GIF, cid: 'bad cid' }] })).toThrow(/Content-ID/)
  })
})

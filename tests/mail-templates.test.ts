/**
 * The email layout and the notices built from integrations' events: escaping, table layout, only http(s) links, the
 * inline picture's size from the file itself, and which notices become emails.
 */
import { describe, expect, it } from 'vitest'
import { gifSize, inlinePicture, jpegSize, renderCard } from '../src/mail/templates.js'
import { invitationCard, noticeCard } from '../src/features/mail/send.js'
import { ShareSchema } from '../src/features/share/model.js'
import type { Recording } from '../src/model/recording.js'

const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0xe0, 0x01, 0x10, 0x01, 0, 0, 0, 0x3b])])
// SOI, an APP0 segment, then SOF0 with height 270 and width 480.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x0e, 0x01, 0xe0, 0x01, 0x01, 0x11, 0x00])])

describe('email layout', () => {
  it('is a table layout with escaped text, a bulletproof button and only http(s) links', () => {
    const { html, text } = renderCard({
      preheader: 'Pre <b>',
      heading: 'A "title" <script>alert(1)</script>',
      paragraphs: ['Line one\nLine two & more'],
      button: { label: 'Open', href: 'javascript:alert(1)' },
      footer: 'Small print',
    })
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('role="presentation"')
    expect(html).toContain('bgcolor="#f97316"')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('Line one<br>Line two &amp; more')
    expect(html).toContain('href="#"')
    expect(html).not.toMatch(/\s(src|href)="(?!#|cid:|https?:)/)
    expect(text).toContain('Line one\nLine two & more')
    expect(text).toContain('Open: javascript:alert(1)')
  })

  it('shows the inline picture as a linked image with width and height from the file', () => {
    expect(gifSize(GIF)).toEqual({ width: 480, height: 272 })
    expect(jpegSize(JPEG)).toEqual({ width: 480, height: 270 })
    expect(gifSize(Buffer.from('not a gif at all'))).toBeUndefined()
    const picture = inlinePicture('gif', GIF, 'p@formrec', 'https://example.com/v/abc', 'A "demo"')!
    expect(picture.attachment).toMatchObject({ filename: 'preview.gif', contentType: 'image/gif', cid: 'p@formrec' })
    expect(picture.image).toEqual({ cid: 'p@formrec', href: 'https://example.com/v/abc', alt: 'A "demo"', width: 480, height: 272 })
    const small = inlinePicture('gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0xf0, 0, 0x78, 0, 0, 0, 0, 0x3b])]), 'q@x', 'https://example.com/', 'x')!
    expect(small.image).toMatchObject({ width: 240, height: 120 })
    const { html } = renderCard({ heading: 'h', paragraphs: [], image: picture.image })
    expect(html).toContain('<a href="https://example.com/v/abc" target="_blank" style="text-decoration:none"><img src="cid:p@formrec" width="480" height="272" alt="A &quot;demo&quot;"')
  })

  it('invites with the note, the page link and no picture when there is none', () => {
    const rec = { id: 'r', title: 'Demo' } as Recording
    const share = ShareSchema.parse({ shareId: 'a'.repeat(22), createdAt: 'x', updatedAt: 'x', privacy: 'people', people: ['ana@example.com'], message: 'Mind the total.' })
    const { html, text } = renderCard(invitationCard(rec, share, 'https://h.example/v/' + 'a'.repeat(22)))
    expect(html).not.toContain('<img')
    expect(html).toContain('Mind the total.')
    expect(text).toContain('Watch the recording: https://h.example/v/')
  })
})

describe('notices that become emails', () => {
  it('turns a code, a notification and a digest with an address into a card, and nothing else', () => {
    const code = noticeCard('code', { to: 'ana@example.com', subject: 'Your code to watch "Demo"', text: 'Your one-time code is 123456. It works until 2026-11-10T10:15:00.000Z.\n\nhttps://h.example/v/x', code: '123456', expiresAt: '2026-11-10T10:15:00.000Z', recording: { title: 'Demo', link: 'https://h.example/v/x' } })!
    expect(code.to).toBe('ana@example.com')
    expect(code.card.code).toBe('123456')
    expect(code.card.button).toEqual({ label: 'Open the recording', href: 'https://h.example/v/x' })
    expect(code.card.paragraphs.join(' ')).toContain('works until 2026-11-10 10:15:00 UTC')
    expect(code.card.paragraphs.some((p) => p.includes('https://'))).toBe(false)
    const note = noticeCard('notification', { to: 'o@example.com', subject: 'Ana commented', text: 'She said hi.\n\n"quote"\n\nhttps://h.example/v/x', recording: { link: 'https://h.example/v/x' } })!
    expect(note.card.paragraphs).toEqual(['She said hi.', '"quote"'])
    expect(noticeCard('digest', { subject: 's', text: 't' })).toBeUndefined()
    expect(noticeCard('shared', { to: 'a@example.com', subject: 's', text: 't' })).toBeUndefined()
    expect(noticeCard('notification', { to: 1, subject: 's', text: 't' })).toBeUndefined()
  })
})

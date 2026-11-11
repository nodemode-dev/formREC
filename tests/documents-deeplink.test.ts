import { describe, expect, it } from 'vitest'
import { parseDeepLink, recordingLink } from '../src/features/documents/deeplink.js'

describe('documents deep links', () => {
  it('routes the links FormRec answers', () => {
    expect(parseDeepLink('formrec://record?mode=screen')).toEqual({ action: 'route', hash: '#/record?mode=screen', target: 'record' })
    expect(parseDeepLink('formrec://record')).toEqual({ action: 'route', hash: '#/record', target: 'record' })
    expect(parseDeepLink('formrec://f/tour-2026-11-10-abc123')).toEqual({ action: 'route', hash: '#/f/tour-2026-11-10-abc123', target: 'recording', id: 'tour-2026-11-10-abc123' })
    expect(parseDeepLink('formrec://f/tour?t=12.5')).toMatchObject({ hash: '#/f/tour', atMs: 12500 })
    expect(parseDeepLink('formrec://share/AbC_-9')).toEqual({ action: 'route', hash: '#/share/AbC_-9', target: 'share', id: 'AbC_-9' })
    expect(parseDeepLink('formrec://library')).toMatchObject({ hash: '#/library' })
    expect(parseDeepLink('formrec://')).toMatchObject({ hash: '#/' })
    expect(parseDeepLink('FORMREC://demo/self-tour')).toMatchObject({ hash: '#/demo/self-tour' })
    expect(parseDeepLink(recordingLink('abc'))).toMatchObject({ hash: '#/f/abc' })
  })

  it('opens packages and videos by absolute path', () => {
    expect(parseDeepLink('formrec://open?file=%2FUsers%2Fme%2FDesktop%2Ftour.frec')).toEqual({ action: 'open', file: '/Users/me/Desktop/tour.frec' })
    expect(parseDeepLink('formrec://open?file=C%3A%5CUsers%5Cme%5Ctour.mp4')).toEqual({ action: 'open', file: 'C:\\Users\\me\\tour.mp4' })
    // The desktop shell's file_link form (src-tauri/src/links.rs: '/' kept, the rest percent-encoded), and ?path=.
    expect(parseDeepLink('formrec://open?file=/home/a/My%20Take.frec')).toEqual({ action: 'open', file: '/home/a/My Take.frec' })
    expect(parseDeepLink('formrec://open?path=/home/a/My%20Take.frec')).toEqual({ action: 'open', file: '/home/a/My Take.frec' })
    expect(parseDeepLink('formrec://open?path=relative.frec')).toMatchObject({ action: 'none' })
    expect(parseDeepLink('formrec://open?file=tour.frec')).toMatchObject({ action: 'none' })
    expect(parseDeepLink('formrec://open?file=%2Fetc%2Fpasswd')).toMatchObject({ action: 'none' })
    expect(parseDeepLink('formrec://open')).toMatchObject({ action: 'none' })
    expect(parseDeepLink('formrec://open?file=%2Fa.frec%00.txt')).toMatchObject({ action: 'none' })
  })

  it('refuses everything else', () => {
    for (const bad of [
      'https://example.com', 'javascript:alert(1)', 'formrec://f/../../etc', 'formrec://f/UPPER', 'formrec://f/a/b',
      'formrec://record?mode=evil', 'formrec://share/a%2Fb', 'formrec://share/<x>', 'formrec://f/a?t=-1', 'formrec://f/a?t=abc',
      'formrec://settings', 'formrec://f/%E0%A4%A', '', 'x'.repeat(5000), 'formrec://library/extra',
    ]) {
      expect(parseDeepLink(bad).action, bad).toBe('none')
    }
  })
})

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

const DIR = path.resolve('apps/google')

describe('apps/google manifest', () => {
  it('has the documented fields the add-on uses', async () => {
    const m = JSON.parse(await readFile(path.join(DIR, 'appsscript.json'), 'utf8'))
    expect(m.runtimeVersion).toBe('V8')
    expect(m.oauthScopes).toEqual(expect.arrayContaining([
      'openid',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/script.external_request',
      'https://www.googleapis.com/auth/gmail.addons.current.action.compose',
      'https://www.googleapis.com/auth/calendar.addons.current.event.read',
      'https://www.googleapis.com/auth/workspace.linkpreview',
    ]))
    expect(m.urlFetchWhitelist.every((u: string) => u.startsWith('https://'))).toBe(true)
    const a = m.addOns
    expect(Object.keys(a.common).sort()).toEqual(['homepageTrigger', 'layoutProperties', 'logoUrl', 'name', 'openLinkUrlPrefixes', 'useLocaleFromApp'])
    expect(a.common.openLinkUrlPrefixes.every((u: string) => u.startsWith('https://'))).toBe(true)
    expect(a.gmail.composeTrigger.selectActions[0]).toMatchObject({ text: expect.any(String), runFunction: 'onGmailCompose' })
    expect(a.gmail.composeTrigger.draftAccess).toBe('NONE')
    expect(a.calendar.eventOpenTrigger.runFunction).toBe('onCalendarEventOpen')
    expect(a.calendar.currentEventAccess).toBe('READ')
    for (const host of ['docs', 'sheets', 'slides']) {
      const t = a[host].linkPreviewTriggers[0]
      expect(t).toMatchObject({ runFunction: 'onLinkPreview', labelText: expect.any(String), logoUrl: expect.stringMatching(/^https:/) })
      expect(t.patterns[0]).toEqual({ hostPattern: 'RELAY_HOST', pathPrefix: 'v' })
    }
  })

  it('names only functions that Code.gs defines, and the clasp template parses', async () => {
    const m = JSON.parse(await readFile(path.join(DIR, 'appsscript.json'), 'utf8'))
    const code = await readFile(path.join(DIR, 'Code.gs'), 'utf8')
    const names = JSON.stringify(m).match(/"(?:runFunction)":\s*"(\w+)"/g)!.map((s) => /"(\w+)"$/.exec(s)![1]!)
    for (const n of names) expect(code).toContain(`function ${n}(`)
    expect(code).toContain('ScriptApp.getIdentityToken()')
    expect(JSON.parse(await readFile(path.join(DIR, '.clasp.json.template'), 'utf8'))).toHaveProperty('scriptId')
    expect(await readFile(path.join(DIR, 'INSTALL.md'), 'utf8')).not.toContain('—')
  })
})

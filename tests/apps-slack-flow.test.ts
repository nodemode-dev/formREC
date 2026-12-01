/**
 * The Slack app against a fake Slack Web API that records requests in the shapes Slack documents:
 * chat.unfurl (https://docs.slack.dev/reference/methods/chat.unfurl/), the video block
 * (https://docs.slack.dev/reference/block-kit/blocks/video-block), views.publish, oauth.v2.access, the slash command
 * payload and response_url (https://docs.slack.dev/interactivity/implementing-slash-commands/).
 */
import { describe, expect, it } from 'vitest'
import { slackApp, sign, SCOPES } from '../src/apps/slack.js'
import { setPolicy } from '../src/features/workspace/policy.js'
import { BASE, NOW, TEAM, call, install, makeKit, post, shareRecording } from './apps-slack-kit.js'

const linkShared = (links: string[], extra: Record<string, unknown> = {}): string => JSON.stringify({
  token: 'x', team_id: 'T1', api_app_id: 'A1', type: 'event_callback', event_id: `Ev${Math.random()}`,
  event: { type: 'link_shared', channel: 'C1', user: 'U9', message_ts: '1700000000.0001', links: links.map((url) => ({ domain: new URL(url).host, url })), ...extra },
})

describe('slack app: unfurl and playback', () => {
  it('unfurls a public share as a video block that plays /e/ in Slack', async () => {
    const kit = await makeKit(slackApp)
    await install(kit)
    const id = await shareRecording(kit, 'public-one', 'Quarterly "tour" <b>x</b>')
    const link = `${BASE}/v/${id}`
    expect((await post(slackApp, kit, 'events', linkShared([link]))).status).toBe(200)
    const [req] = await kit.slack.waitFor('/api/chat.unfurl')
    expect(req!.method).toBe('POST')
    expect(req!.headers.authorization).toBe(`Bearer ${TEAM.botToken}`)
    expect(req!.headers['content-type']).toContain('application/json')
    expect(req!.body.channel).toBe('C1')
    expect(req!.body.ts).toBe('1700000000.0001')
    const block = req!.body.unfurls[link].blocks[0]
    expect(block).toEqual({
      type: 'video',
      title: { type: 'plain_text', text: 'Quarterly "tour" <b>x</b>' },
      title_url: link,
      description: { type: 'plain_text', text: 'About Quarterly "tour" <b>x</b>' },
      video_url: `${BASE}/e/${id}`,
      alt_text: 'Quarterly "tour" <b>x</b> (1:23)',
      thumbnail_url: `${BASE}/s-api/${id}/media/poster`,
      provider_name: 'FormREC',
      author_name: 'Mack',
    })
    expect(block.video_url.startsWith('https://')).toBe(true)
    expect(new URL(block.video_url).host).toBe(new URL(BASE).host)
    await kit.slack.close()
  })

  it('uses unfurl_id and source in the composer, and skips links that are not shares', async () => {
    const kit = await makeKit(slackApp)
    await install(kit)
    const id = await shareRecording(kit, 'public-two', 'Two')
    const link = `${BASE}/v/${id}?t=1m5s`
    await post(slackApp, kit, 'events', linkShared([link, `${BASE}/v/${'a'.repeat(22)}`], { channel: undefined, message_ts: undefined, unfurl_id: 'C1.123.abc', source: 'composer' }))
    const [req] = await kit.slack.waitFor('/api/chat.unfurl')
    expect(req!.body.unfurl_id).toBe('C1.123.abc')
    expect(req!.body.source).toBe('composer')
    expect(req!.body.channel).toBeUndefined()
    expect(Object.keys(req!.body.unfurls)).toEqual([link])
    await kit.slack.close()
  })

  it('unfurls only the plain link for a protected share and when previews are off', async () => {
    const kit = await makeKit(slackApp)
    await install(kit)
    const secret = await shareRecording(kit, 'locked-one', 'Secret roadmap', { privacy: 'password', password: 'correct horse battery' })
    const open = await shareRecording(kit, 'open-one', 'Open roadmap')
    await setPolicy(kit.dataDir, { previews: 'off' })
    const a = `${BASE}/v/${secret}`
    const b = `${BASE}/v/${open}`
    await post(slackApp, kit, 'events', linkShared([a, b]))
    const [req] = await kit.slack.waitFor('/api/chat.unfurl')
    for (const link of [a, b]) {
      expect(req!.body.unfurls[link]).toEqual({ blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `<${link}>` } }] })
    }
    expect(req!.raw).not.toContain('Secret roadmap')
    expect(req!.raw).not.toContain('Open roadmap')
    expect(req!.raw).not.toContain('"video"')
    expect(req!.raw).not.toContain('poster')
    await kit.slack.close()
  })

  it('ignores events from a team that has not installed the app', async () => {
    const kit = await makeKit(slackApp)
    const id = await shareRecording(kit, 'public-three', 'Three')
    await post(slackApp, kit, 'events', linkShared([`${BASE}/v/${id}`]))
    await new Promise((r) => setTimeout(r, 150))
    expect(kit.slack.seen).toHaveLength(0)
    expect(kit.logs.join()).toContain('has not installed')
    await kit.slack.close()
  })
})

describe('slack app: slash command, buttons and App Home', () => {
  const form = (o: Record<string, string>): string => new URLSearchParams({ team_id: 'T1', channel_id: 'C1', user_id: 'U9', command: '/formrec', response_url: '', ...o }).toString()

  it('/formrec alone replies ephemerally with recent shares to post', async () => {
    const kit = await makeKit(slackApp)
    await install(kit)
    const id = await shareRecording(kit, 'cmd-one', 'Demo day')
    const r = await post(slackApp, kit, 'command', form({ text: '', response_url: `${kit.slack.url}/hooks/R1` }), { contentType: 'application/x-www-form-urlencoded' })
    expect(r.status).toBe(200)
    const [req] = await kit.slack.waitFor('/hooks/R1')
    expect(req!.body.response_type).toBe('ephemeral')
    const row = req!.body.blocks.find((b: any) => b.accessory)
    expect(row.text.text).toContain('*Demo day*')
    expect(row.text.text).toContain(`<${BASE}/v/${id}>`)
    expect(row.accessory).toMatchObject({ type: 'button', action_id: 'formrec_post', value: id })
    await kit.slack.close()
  })

  it('/formrec <link> posts the video block in the channel, in either of Slack link forms', async () => {
    const kit = await makeKit(slackApp)
    await install(kit)
    const id = await shareRecording(kit, 'cmd-two', 'Walkthrough')
    const link = `${BASE}/v/${id}`
    await post(slackApp, kit, 'command', form({ text: `<${link}|label>`, response_url: `${kit.slack.url}/hooks/R2` }), { contentType: 'application/x-www-form-urlencoded' })
    const [req] = await kit.slack.waitFor('/hooks/R2')
    expect(req!.body.response_type).toBe('in_channel')
    expect(req!.body.blocks[0]).toMatchObject({ type: 'video', video_url: `${BASE}/e/${id}`, title_url: link })
    await post(slackApp, kit, 'command', form({ text: `${BASE}/v/${'b'.repeat(22)}`, response_url: `${kit.slack.url}/hooks/R3` }), { contentType: 'application/x-www-form-urlencoded' })
    const [nope] = await kit.slack.waitFor('/hooks/R3')
    expect(nope!.body.response_type).toBe('ephemeral')
    await kit.slack.close()
  })

  it('/formrec record replies with a link that opens the recorder through the deep link', async () => {
    const kit = await makeKit(slackApp)
    await post(slackApp, kit, 'command', form({ text: 'record', response_url: `${kit.slack.url}/hooks/R4` }), { contentType: 'application/x-www-form-urlencoded' })
    const [req] = await kit.slack.waitFor('/hooks/R4')
    expect(req!.body.response_type).toBe('ephemeral')
    expect(req!.body.text).toContain(`${BASE}/apps/slack/record`)
    const go = await call(slackApp, kit, 'GET', 'record', '')
    expect(go.status).toBe(302)
    expect(go.headers.location).toBe('formrec://record?mode=screen')
    await kit.slack.close()
  })

  it('refuses a response_url that is not Slack', async () => {
    const kit = await makeKit(slackApp)
    await post(slackApp, kit, 'command', form({ text: 'record', response_url: 'https://evil.example.net/hook' }), { contentType: 'application/x-www-form-urlencoded' })
    await new Promise((r) => setTimeout(r, 150))
    expect(kit.slack.seen).toHaveLength(0)
    expect(kit.logs.join()).toContain('response_url')
    await kit.slack.close()
  })

  it('the Post button posts that share to the channel', async () => {
    const kit = await makeKit(slackApp)
    await install(kit)
    const id = await shareRecording(kit, 'btn-one', 'Button demo')
    const payload = JSON.stringify({ type: 'block_actions', team: { id: 'T1' }, response_url: `${kit.slack.url}/hooks/R5`, actions: [{ action_id: 'formrec_post', value: id }] })
    expect((await post(slackApp, kit, 'interactive', new URLSearchParams({ payload }).toString(), { contentType: 'application/x-www-form-urlencoded' })).status).toBe(200)
    const [req] = await kit.slack.waitFor('/hooks/R5')
    expect(req!.body.response_type).toBe('in_channel')
    expect(req!.body.replace_original).toBe(false)
    expect(req!.body.blocks[0].video_url).toBe(`${BASE}/e/${id}`)
    await kit.slack.close()
  })

  it('app_home_opened publishes the Home tab with recent recordings (views.publish)', async () => {
    const kit = await makeKit(slackApp)
    await install(kit)
    const id = await shareRecording(kit, 'home-one', 'Home demo')
    await post(slackApp, kit, 'events', JSON.stringify({ type: 'event_callback', event_id: 'EvHome1', team_id: 'T1', event: { type: 'app_home_opened', user: 'U9', tab: 'home' } }))
    const [req] = await kit.slack.waitFor('/api/views.publish')
    expect(req!.headers.authorization).toBe(`Bearer ${TEAM.botToken}`)
    expect(req!.body.user_id).toBe('U9')
    expect(req!.body.view.type).toBe('home')
    const texts = JSON.stringify(req!.body.view.blocks)
    expect(texts).toContain(`<${BASE}/v/${id}|Home demo>`)
    expect(texts).toContain('/apps/slack/record')
    await kit.slack.close()
  })
})

describe('slack app: OAuth v2 install', () => {
  it('redirects to Slack authorize with the scopes, the redirect URL and a signed state', async () => {
    const kit = await makeKit(slackApp)
    const r = await call(slackApp, kit, 'GET', 'install', '')
    expect(r.status).toBe(302)
    const u = new URL(String(r.headers.location))
    expect(`${u.origin}${u.pathname}`).toBe('https://slack.com/oauth/v2/authorize')
    expect(u.searchParams.get('client_id')).toBe('cid')
    expect(u.searchParams.get('scope')).toBe(SCOPES.join(','))
    expect(u.searchParams.get('redirect_uri')).toBe(`${BASE}/apps/slack/oauth`)
    expect(u.searchParams.get('state')).toMatch(/^\d+\.[0-9a-f]{32}$/)
    await kit.slack.close()
  })

  it('exchanges the code with Basic auth and keeps the bot token by team id', async () => {
    const kit = await makeKit(slackApp)
    kit.slack.replies['oauth.v2.access'] = { ok: true, access_token: 'xoxb-new', token_type: 'bot', scope: 'commands', bot_user_id: 'UB', app_id: 'A1', team: { id: 'T77', name: 'Zed' }, authed_user: { id: 'UINST' } }
    const state = new URL(String((await call(slackApp, kit, 'GET', 'install', '')).headers.location)).searchParams.get('state')!
    const r = await call(slackApp, kit, 'GET', `oauth?code=thecode&state=${state}`, '')
    expect(r.status).toBe(200)
    const [req] = await kit.slack.waitFor('/api/oauth.v2.access')
    expect(req!.method).toBe('POST')
    expect(req!.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(req!.headers.authorization).toBe(`Basic ${Buffer.from('cid:csecret').toString('base64')}`)
    expect(req!.body).toEqual({ code: 'thecode', redirect_uri: `${BASE}/apps/slack/oauth` })
    const saved = await kit.ctx.readState('slack', 'installations', (await import('zod')).z.any())
    expect(saved.teams.T77).toMatchObject({ teamId: 'T77', teamName: 'Zed', botToken: 'xoxb-new', installerId: 'UINST', botUserId: 'UB' })
    await kit.slack.close()
  })

  it('refuses a forged or stale state and a Slack error', async () => {
    const kit = await makeKit(slackApp)
    expect((await call(slackApp, kit, 'GET', 'oauth?code=c&state=123.deadbeef', '')).status).toBe(400)
    expect((await call(slackApp, kit, 'GET', 'oauth?code=c', '')).status).toBe(400)
    const old = `${Math.floor(NOW.getTime() / 1000) - 3600}`
    const { createHmac } = await import('node:crypto')
    const mac = createHmac('sha256', 'signing-secret-for-tests').update(`state:${old}`).digest('hex').slice(0, 32)
    expect((await call(slackApp, kit, 'GET', `oauth?code=c&state=${old}.${mac}`, '')).status).toBe(400)
    const state = new URL(String((await call(slackApp, kit, 'GET', 'install', '')).headers.location)).searchParams.get('state')!
    kit.slack.replies['oauth.v2.access'] = { ok: false, error: 'invalid_code' }
    const bad = await call(slackApp, kit, 'GET', `oauth?code=c&state=${state}`, '')
    expect(bad.status).toBe(400)
    expect(bad.text).toContain('invalid_code')
    expect(sign('a', '1', 'b')).toMatch(/^v0=/)
    await kit.slack.close()
  })
})

/** Slack's request signature (v0 HMAC-SHA256, 5 minute window), the URL check and replayed events. */
import { describe, expect, it } from 'vitest'
import { slackApp, verifySignature, sign } from '../src/apps/slack.js'
import { appById } from '../src/apps/index.js'
import { BASE, NOW, SIGNING, call, makeKit, post } from './apps-slack-kit.js'

const T = Math.floor(NOW.getTime() / 1000)

describe('slack request signature', () => {
  it('is listed as the slack app with its fields', () => {
    expect(appById('slack')).toBe(slackApp)
    expect(slackApp.fields.filter((f) => f.secret).map((f) => f.key)).toEqual(['client_secret', 'signing_secret'])
    expect(slackApp.fields.map((f) => f.key)).toContain('notification_channel')
  })

  it('matches Slack documented example algorithm and rejects every deviation', () => {
    const body = 'token=x&team_id=T1&text=hi'
    const sig = sign(SIGNING, String(T), body)
    expect(sig).toMatch(/^v0=[0-9a-f]{64}$/)
    expect(verifySignature(SIGNING, String(T), sig, body, NOW.getTime())).toBe(true)
    expect(verifySignature('other', String(T), sig, body, NOW.getTime())).toBe(false)
    expect(verifySignature(SIGNING, String(T), sig, `${body}x`, NOW.getTime())).toBe(false)
    expect(verifySignature(SIGNING, String(T), sig.slice(0, -2), body, NOW.getTime())).toBe(false)
    expect(verifySignature(SIGNING, undefined, sig, body, NOW.getTime())).toBe(false)
    expect(verifySignature('', String(T), sig, body, NOW.getTime())).toBe(false)
    // The window is 300 seconds either side.
    const old = sign(SIGNING, String(T - 299), body)
    expect(verifySignature(SIGNING, String(T - 299), old, body, NOW.getTime())).toBe(true)
    const stale = sign(SIGNING, String(T - 301), body)
    expect(verifySignature(SIGNING, String(T - 301), stale, body, NOW.getTime())).toBe(false)
    const future = sign(SIGNING, String(T + 301), body)
    expect(verifySignature(SIGNING, String(T + 301), future, body, NOW.getTime())).toBe(false)
  })

  it('answers the url_verification challenge only for a signed request', async () => {
    const kit = await makeKit(slackApp)
    const body = JSON.stringify({ type: 'url_verification', token: 'x', challenge: 'abc123' })
    const ok = await post(slackApp, kit, 'events', body)
    expect(ok.status).toBe(200)
    expect(JSON.parse(ok.text)).toEqual({ challenge: 'abc123' })
    expect((await post(slackApp, kit, 'events', body, { secret: 'wrong' })).status).toBe(401)
    expect((await post(slackApp, kit, 'events', body, { ts: T - 301 })).status).toBe(401)
    expect((await call(slackApp, kit, 'POST', 'events', body, { 'content-type': 'application/json' })).status).toBe(401)
    await kit.slack.close()
  })

  it('rejects a replayed old request and runs a repeated event once', async () => {
    const kit = await makeKit(slackApp)
    await kit.ctx.writeState('slack', 'installations', (await import('zod')).z.any(), { teams: { T1: { teamId: 'T1', teamName: 'A', botToken: 'xoxb-1', botUserId: 'B', installerId: 'U1', installedAt: NOW.toISOString() } } })
    const body = JSON.stringify({ type: 'event_callback', event_id: 'Ev-replay-1', team_id: 'T1', event: { type: 'app_home_opened', user: 'U1', tab: 'home' } })
    expect((await post(slackApp, kit, 'events', body)).status).toBe(200)
    await kit.slack.waitFor('/api/views.publish')
    // The same signed delivery again inside the window is acknowledged and not run twice (Slack retries are the same event).
    expect((await post(slackApp, kit, 'events', body)).status).toBe(200)
    // The same bytes sent ten minutes later, as an attacker replaying a capture would, fail the window.
    const replay = await post(slackApp, kit, 'events', body, { ts: T - 600 })
    expect(replay.status).toBe(401)
    await new Promise((r) => setTimeout(r, 150))
    expect(kit.slack.hits('/api/views.publish')).toHaveLength(1)
    await kit.slack.close()
  })

  it('refuses everything while the signing secret is not set, and unknown routes', async () => {
    const kit = await makeKit(slackApp, { signing_secret: '' })
    expect((await post(slackApp, kit, 'events', '{}', { secret: '' })).status).toBe(503)
    kit.config.signing_secret = SIGNING
    expect((await call(slackApp, kit, 'GET', 'events', '')).status).toBe(404)
    expect(BASE).toContain('https')
    await kit.slack.close()
  })
})

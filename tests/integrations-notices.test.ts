/**
 * Integrations' webhooks hear the other features (notices.ts), with every event made by the feature that owns it:
 * a share made by share's saveShare, a view line written by share's appendEvent, a one-time code from share's Access,
 * a viewer's comment through engage's addComment (which notifies the owner), and engage's digest event.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Library } from '../src/store/library.js'
import { feature } from '../src/features/integrations/index.js'
import { addWebhook } from '../src/features/integrations/connections.js'
import type { FeatureContext } from '../src/features/types.js'
import { appendEvent, readSettings, saveShare } from '../src/features/share/store.js'
import { ShareInputSchema } from '../src/features/share/model.js'
import { runtimeFor } from '../src/features/share/runtime.js'
import { engageStore } from '../src/features/engage/index.js'
import { addComment } from '../src/features/engage/handlers.js'
import { maybeDigest } from '../src/features/engage/hub.js'
import { fakeServices, type Fake } from './integrations-fake.js'
import { tempDir } from './helpers.js'

const REC = 'notice-take-2026-11-10'
let fake: Fake
let ctx: FeatureContext
let library: Library

const got = (event: string) => fake.seen.filter((s) => s.headers['x-formrec-event'] === event).map((s) => (s.json as { data: any }).data)

beforeAll(async () => {
  fake = await fakeServices()
  fake.on('POST /hook', { status: 204 })
  const dataDir = await tempDir('formrec-int-notices-')
  library = new Library(dataDir)
  await library.prepare(REC)
  await writeFile(path.join(library.folder(REC), 'video.webm'), 'webm')
  await library.save({
    formrec: 1, id: REC, title: 'Checkout walkthrough', summary: '', source: 'person', createdAt: '2026-11-10T10:00:00.000Z',
    video: 'video.webm', durationMs: 30_000, chapters: [],
  })
  ctx = { library, dataDir, token: 'n'.repeat(40), events: library.events, port: () => undefined, now: () => new Date('2026-11-10T12:00:00Z'), webDir: dataDir }
  await addWebhook(dataDir, { label: 'All', url: `${fake.base}/hook`, events: ['shared', 'viewed', 'commented', 'notification', 'digest', 'code'] })
  await engageStore(ctx).setSettings({ ownerEmail: 'owner@example.com' })
  await feature.start!(ctx)
})
afterAll(async () => {
  await feature.stop!()
  await fake.close()
})

describe('webhooks from share and engage', () => {
  it('fires shared once for a new share, and viewed for each view line share writes', async () => {
    const share = await saveShare(library, REC, ShareInputSchema.parse({}), 'person', ctx.now())
    await expect.poll(() => got('shared').length, { timeout: 5000 }).toBe(1)
    expect(got('shared')[0]).toMatchObject({ recording: { id: REC, title: 'Checkout walkthrough' }, share: { shareId: share.shareId } })
    // Saving it again changes settings; it is not a new share.
    await saveShare(library, REC, ShareInputSchema.parse({ message: 'hi' }), 'person', ctx.now())
    await appendEvent(library, REC, { type: 'view', atMs: 0, visit: 'visit-abcdefgh', ts: ctx.now().toISOString(), shareId: share.shareId, email: 'ana@example.com' })
    await appendEvent(library, REC, { type: 'progress', atMs: 5000, visit: 'visit-abcdefgh', ts: ctx.now().toISOString(), shareId: share.shareId })
    await expect.poll(() => got('viewed').length, { timeout: 5000 }).toBe(1)
    expect(got('viewed')[0]).toMatchObject({ recording: { id: REC }, viewer: 'ana@example.com', shareId: share.shareId, visit: 'visit-abcdefgh' })
    expect(got('shared')).toHaveLength(1)
  })

  it('sends a one-time code as an email-style notice to the viewer', async () => {
    const share = await saveShare(library, REC, ShareInputSchema.parse({ privacy: 'people', people: ['ana@example.com'] }), 'person', ctx.now())
    const pending = runtimeFor(ctx).access.startCode(share, await readSettings(ctx.dataDir), 'ana@example.com')
    expect(pending).toBeDefined()
    await expect.poll(() => got('code').length, { timeout: 5000 }).toBe(1)
    const code = got('code')[0]
    expect(code).toMatchObject({ to: 'ana@example.com', code: pending!.code, recording: { id: REC } })
    expect(code.subject).toContain('Checkout walkthrough')
    expect(code.text).toContain(pending!.code)
  })

  it('fires commented and a notice to the owner when a viewer comments', async () => {
    await addComment(engageStore(ctx), { id: 'v-ana', name: 'Ana', email: 'ana@example.com', owner: false }, REC, { text: 'The total is wrong here', atMs: 4000 })
    await expect.poll(() => got('commented').length, { timeout: 5000 }).toBe(1)
    expect(got('commented')[0]).toMatchObject({ recording: { id: REC }, comment: { kind: 'comment', body: 'The total is wrong here', atMs: 4000 } })
    await expect.poll(() => got('notification').length, { timeout: 5000 }).toBeGreaterThanOrEqual(1)
    expect(got('notification').find((n) => n.kind === 'comment')).toMatchObject({ to: 'owner@example.com', recording: { id: REC } })
  })

  it('sends the digest engage announces', async () => {
    const store = engageStore(ctx)
    await store.setSettings({ digest: { enabled: true, hour: 0, send: true } })
    const value = await maybeDigest(store)
    expect(value).toBeDefined()
    await expect.poll(() => got('digest').length, { timeout: 5000 }).toBe(1)
    expect(got('digest')[0]).toMatchObject({ to: 'owner@example.com', subject: 'Your FormRec daily digest', digest: { comments: value!.comments } })
    expect(got('digest')[0].text).toContain('comment')
    // The digest's own notification is not sent a second time as a notification event.
    expect(got('notification').some((n) => n.kind === 'digest')).toBe(false)
  })
})

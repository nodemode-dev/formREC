/**
 * The analytics feature: FormRec's engagement data as one documented schema (schema.ts) exported on demand and on a
 * schedule to a folder (CSV or NDJSON), straight into the person's own PostgreSQL, BigQuery or Snowflake (no driver and
 * no go-between: pg.ts, load-bigquery.ts, load-snowflake.ts), or streamed as `analytics` events through the
 * integrations webhooks. Docs: docs/analytics.md. Routes under /api/analytics (routes.ts), MCP tool
 * formrec_analytics_export (mcp.ts), Settings, Analytics export.
 *
 * Every minute a timer runs the destinations that are due (run.ts isDue); destinations set to `stream` also run a few
 * seconds after a view event or a comment, so a pipeline hears about them almost at once.
 */
import type { Feature, FeatureContext, FeatureMcpDeps } from '../types.js'
import { engageStore } from '../engage/index.js'
import { shareNews } from '../share/store.js'
import { dispatch } from '../integrations/webhooks.js'
import { registerAnalyticsTool } from './mcp.js'
import { analyticsRoutes } from './routes.js'
import { runDue, type RunEnv } from './run.js'
import { AnalyticsStore } from './store.js'

export const KICK_DELAY_MS = 3000

function envFor(ctx: Pick<FeatureContext, 'library' | 'dataDir' | 'now'>): RunEnv {
  return { library: ctx.library, dataDir: ctx.dataDir, now: () => ctx.now(), dispatch: (data) => dispatch(ctx.dataDir, 'analytics', data) }
}

const stops = new Map<FeatureContext, () => void>()

export const feature: Feature = {
  id: 'analytics',
  routes: (ctx) => analyticsRoutes(new AnalyticsStore(ctx.dataDir, () => ctx.now()), () => envFor(ctx)),
  async start(ctx) {
    const store = new AnalyticsStore(ctx.dataDir, () => ctx.now())
    const tick = () => void runDue(envFor(ctx), store).catch(() => undefined)
    const timer = setInterval(tick, 60_000)
    timer.unref()
    let kick: NodeJS.Timeout | undefined
    // Soon after something happens, the stream destinations run (the minute timer would also find it).
    const soon = () => {
      kick ??= setTimeout(() => {
        kick = undefined
        void (async () => {
          const streams = (await store.destinations()).filter((d) => d.enabled && d.schedule === 'stream')
          if (streams.length > 0) await runDue(envFor(ctx), store)
        })().catch(() => undefined)
      }, KICK_DELAY_MS)
      kick.unref()
    }
    const onEvent = (dataDir: string) => { if (dataDir === ctx.dataDir) soon() }
    const engage = engageStore(ctx)
    shareNews.on('event', onEvent)
    engage.events.on('notification', soon)
    stops.set(ctx, () => {
      clearInterval(timer)
      if (kick) clearTimeout(kick)
      shareNews.off('event', onEvent)
      engage.events.off('notification', soon)
    })
  },
  async stop() {
    for (const stop of stops.values()) stop()
    stops.clear()
  },
  mcp(server, deps: FeatureMcpDeps) {
    registerAnalyticsTool(server, deps, (d) => envFor({ library: d.library, dataDir: d.dataDir, now: () => new Date() }))
  },
}

/**
 * Interactive demos: a click-through demo made from a recording with steps (a walkthrough). One picture per step,
 * a hotspot over the element the step pointed at, the step's words as the callout, Back and Next, keys, a progress
 * line and an end card with the recording's call to action. Edits (step text, hotspot position, hidden steps) are
 * stored per recording in interactive.json. It opens in the app at #/interactive/:id, on share servers at
 * /i/:shareId behind the same gates as /v/ (share/listener.ts), embeds with ?embed=1, and exports as a zip whose
 * demo.html works offline. Routes in routes.ts, tools in mcp.ts, the format in model.ts, the build in build.ts.
 */
import type { Feature } from '../types.js'
import { registerInteractiveTools } from './mcp.js'
import { interactiveRoutes } from './routes.js'

export const feature: Feature = {
  id: 'interactive',
  /** The demo and its pictures sit in the recording's folder; the media route serves them to the owner. */
  files: /^interactive(\.json|-[1-9][0-9]?\.(webp|png))$/,
  routes: interactiveRoutes,
  mcp: registerInteractiveTools,
}

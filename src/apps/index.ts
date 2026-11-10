/**
 * Every integration app's server half, in the order Settings lists them. One line per app.
 */
import type { IntegrationApp } from './types.js'

import { slackApp } from './slack.js'

export const APPS: readonly IntegrationApp[] = [slackApp]

export function appById(id: string): IntegrationApp | undefined {
  return APPS.find((a) => a.id === id)
}

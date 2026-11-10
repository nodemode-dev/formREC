/**
 * Every integration app's server half, in the order Settings lists them. One line per app.
 */
import { googleApp } from './google.js'
import { slackApp } from './slack.js'
import type { IntegrationApp } from './types.js'

export const APPS: readonly IntegrationApp[] = [slackApp, googleApp]

export function appById(id: string): IntegrationApp | undefined {
  return APPS.find((a) => a.id === id)
}

/**
 * Every integration app's server half, in the order Settings lists them. One line per app.
 */
import { figmaApp } from './figma.js'
import { githubApp } from './github.js'
import { gitlabApp } from './gitlab.js'
import { googleApp } from './google.js'
import { hubspotApp } from './hubspot.js'
import { intercomApp } from './intercom.js'
import { jiraApp } from './jira.js'
import { linearApp } from './linear.js'
import { notionApp } from './notion.js'
import { salesforceApp } from './salesforce.js'
import { slackApp } from './slack.js'
import type { IntegrationApp } from './types.js'
import { zendeskApp } from './zendesk.js'

export const APPS: readonly IntegrationApp[] = [
  slackApp, googleApp, salesforceApp, hubspotApp, zendeskApp, intercomApp, githubApp, gitlabApp, jiraApp, linearApp, notionApp, figmaApp,
]

export function appById(id: string): IntegrationApp | undefined {
  return APPS.find((a) => a.id === id)
}

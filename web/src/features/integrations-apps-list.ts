/**
 * The twelve integration apps in the order Settings lists them (src/apps/index.ts APPS). Only the id and the name:
 * Settings builds these rows before the first paint so nothing moves when the server's details arrive. A test keeps
 * this list equal to APPS.
 */
export const APP_ROWS: readonly { id: string; title: string }[] = [
  { id: 'slack', title: 'Slack' },
  { id: 'google', title: 'Google Workspace' },
  { id: 'salesforce', title: 'Salesforce' },
  { id: 'hubspot', title: 'HubSpot' },
  { id: 'zendesk', title: 'Zendesk' },
  { id: 'intercom', title: 'Intercom' },
  { id: 'github', title: 'GitHub' },
  { id: 'gitlab', title: 'GitLab' },
  { id: 'jira', title: 'Jira' },
  { id: 'linear', title: 'Linear' },
  { id: 'formmd', title: 'form.md' },
  { id: 'figma', title: 'Figma' },
]

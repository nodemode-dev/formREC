/**
 * The integrations feature's client side, registered through ./registry.ts when this module loads: the Settings
 * section (integrations-settings.ts), the player's Send to menu (integrations-send.ts), the #/meetings view and its
 * reminders (integrations-meetings.ts), and a command to open Meetings.
 */
import { commands, playerActions, settingsSections, viewRoutes } from './registry.js'
import { integrationsSettings } from './integrations-settings.js'
import { sendMenu } from './integrations-send.js'
import { meetingsView, startReminders } from './integrations-meetings.js'

const SVG = 'http://www.w3.org/2000/svg'

/** Two linked nodes: the section's rail icon (inline currentColor SVG). */
function plugIcon(): Element {
  const svg = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'aria-hidden': 'true', class: 'ic' })) svg.setAttribute(k, v)
  for (const d of ['M9 7V3M15 7V3', 'M6 7h12v4a6 6 0 0 1-12 0z', 'M12 17v4']) {
    const p = document.createElementNS(SVG, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

settingsSections.add({ id: 'integrations', title: 'Integrations', order: 60, icon: plugIcon, render: integrationsSettings })

playerActions.add({ id: 'integrations-send', order: 50, render: (ctx) => sendMenu(ctx) })

viewRoutes.add({ id: 'meetings', pattern: /^\/meetings$/, title: 'Meetings', view: () => meetingsView() })

commands.add({ id: 'integrations.meetings', label: 'Meetings', run: () => { location.hash = '#/meetings' } })

// Reminders only make sense in the app window, not in a page that loads this module for something else.
if (document.getElementById('view')) startReminders()

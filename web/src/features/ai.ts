/**
 * The ai feature's client side: the player's AI panel and its Prompt for agent action, the #/ask view (Ask your
 * recordings), a command to open it, and the AI section of Settings. Registered at module load (./registry.ts).
 */
import { commands, playerActions, playerPanels, settingsSections, viewRoutes } from './registry.js'
import { aiPanel, promptAction } from '../ai-panel.js'
import { askView } from '../ai-ask.js'
import { aiSettings } from '../ai-settings.js'
import { aiIcon } from '../ai-client.js'

playerPanels.add({ id: 'ai', title: 'AI', order: 40, render: aiPanel })
playerActions.add({ id: 'ai-prompt', order: 40, render: promptAction })
viewRoutes.add({ id: 'ask', pattern: /^\/ask$/, title: 'Ask your recordings', view: askView })
commands.add({ id: 'ai.ask', label: 'Ask your recordings', shortcut: 'mod+shift+k', run: () => { location.hash = '#/ask' } })
settingsSections.add({ id: 'ai', title: 'AI', order: 40, icon: () => aiIcon('spark', 16), render: aiSettings })

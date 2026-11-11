/**
 * The redact feature's client side: the player's Privacy panel (web/src/redact-panel.ts), for every recording
 * with a picture or a voice.
 */
import { playerPanels, settingsSections } from './registry.js'
import { privacyPanel } from '../redact-panel.js'
import { redactSettings } from '../redact-settings.js'
import { icon } from '../view-kit.js'

playerPanels.add({ id: 'privacy', title: 'Privacy', order: 78, render: privacyPanel })
settingsSections.add({ id: 'redaction', title: 'Redaction', order: 66, icon: () => icon('shield', 16), render: redactSettings })

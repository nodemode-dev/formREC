import { playerLayers, playerPanels, settingsSections, studioPlugins } from './registry.js'
import { h } from '../dom.js'
import { icon } from '../view-kit.js'
import { voiceoverLayer, voiceoverPanel } from '../voiceover-panel.js'
import { voiceSettings, voiceStudioPanel } from '../voiceover-settings.js'

playerPanels.add({ id: 'voiceover', title: 'Voice-over', order: 45, when: (ctx) => !ctx.demo, render: voiceoverPanel })
playerLayers.add({ id: 'voiceover', order: 65, place: 'stage', render: voiceoverLayer })
settingsSections.add({ id: 'voice', title: 'Voice', order: 42, icon: () => h('span', { class: 'vo-set-icon' }, icon('mic', 16)), render: voiceSettings })
studioPlugins.add({ id: 'voiceover', order: 70, panel: voiceStudioPanel })

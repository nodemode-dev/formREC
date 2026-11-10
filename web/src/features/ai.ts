/**
 * The ai feature's client side: the player's AI panel and its Prompt for agent action, the #/ask view (Ask your
 * recordings), a command to open it, and the AI section of Settings. Registered at module load (./registry.ts).
 */
import { commands, playerActions, playerLayers, playerPanels, recordingActions, settingsSections, studioPlugins, viewRoutes } from './registry.js'
import { token } from '../api.js'
import { avatarLayer, toggleAvatar } from '../avatar-layer.js'
import { avatarSettings } from '../avatar-settings.js'
import { avatarStudioPlugin } from '../avatar-studio.js'
import { aiPanel, promptAction } from '../ai-panel.js'
import { askView } from '../ai-ask.js'
import { aiSettings } from '../ai-settings.js'
import { aiIcon } from '../ai-client.js'

playerPanels.add({ id: 'ai', title: 'AI', order: 40, render: aiPanel })
playerActions.add({ id: 'ai-prompt', order: 40, render: promptAction })
viewRoutes.add({ id: 'ask', pattern: /^\/ask$/, title: 'Ask your recordings', view: askView })
commands.add({ id: 'ai.ask', label: 'Ask your recordings', shortcut: 'mod+shift+k', run: () => { location.hash = '#/ask' } })
/*
 * Apply two review-only outputs (Loom R4-86, R4-66): the AI's suggested overlays go onto the annotate track (edit or
 * remove them in the editor; applying again replaces them), and the suggested Jira updates become Jira work items
 * through Integrations. Both ask first and say what happened; nothing is applied without the person choosing it.
 */
async function applyAi(id: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/ai/recordings/${encodeURIComponent(id)}/apply`, {
    method: 'POST', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const out = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: string }
  if (!res.ok) throw new Error(out.error ?? res.statusText)
  return out
}

recordingActions.add({
  id: 'ai-apply-overlays',
  label: 'Add the AI overlays to the video',
  order: 45,
  run: async (rec) => {
    if (!confirm('Add the AI\'s suggested overlays (an intro, a title at each step, an outro) to this recording\'s annotations? You can edit or remove them afterwards.')) return
    try {
      const out = await applyAi(rec.id, { kind: 'overlays' })
      alert(`Added ${String(out.added)} overlays. Open Edit, Annotate to change them.`)
      // Draw the player again (the router's own redraw, as the player's reload does), so the overlays show.
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    } catch (error) {
      alert((error as Error).message)
    }
  },
})

recordingActions.add({
  id: 'ai-apply-jira',
  label: 'Create the AI Jira updates',
  order: 46,
  run: async (rec) => {
    const res = await fetch(`/api/ai/recordings/${encodeURIComponent(rec.id)}/jira-updates`, { headers: { Authorization: `Bearer ${token()}` } })
    const { updates = [] } = (await res.json().catch(() => ({}))) as { updates?: { title: string }[] }
    if (updates.length === 0) return alert('Make the Jira updates first (AI panel, Extras, Jira work updates).')
    if (!confirm(`Create ${updates.length} Jira work items?\n\n${updates.map((u) => `- ${u.title}`).join('\n')}`)) return
    try {
      const out = await applyAi(rec.id, { kind: 'jira-updates' }) as { created?: { title: string; id?: string; error?: string }[] }
      alert((out.created ?? []).map((c) => (c.error ? `Not created: ${c.title} (${c.error})` : `Created ${c.id ?? ''}: ${c.title}`)).join('\n'))
    } catch (error) {
      alert((error as Error).message)
    }
  },
})

// The synthetic avatar (R2-45): a drawn face that speaks the voice-over over the picture, labelled synthetic.
playerLayers.add({ id: 'ai-avatar', order: 60, place: 'stage', render: avatarLayer })
recordingActions.add({
  id: 'ai-avatar',
  label: 'AI avatar on or off',
  order: 48,
  run: async (rec) => {
    try {
      alert(await toggleAvatar(rec.id))
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    } catch (error) {
      alert((error as Error).message)
    }
  },
})

// Frames for Figma (R4-70): a zip of a PNG at each step to drag onto a Figma canvas, with README.txt.
recordingActions.add({
  id: 'ai-figma-frames',
  label: 'Frames for Figma (PNG)',
  order: 47,
  when: (rec) => Boolean(rec.video),
  run: async (rec) => {
    const res = await fetch(`/api/ai/recordings/${encodeURIComponent(rec.id)}/figma`, { headers: { Authorization: `Bearer ${token()}` } })
    if (!res.ok) return alert(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText)
    const url = URL.createObjectURL(await res.blob())
    const a = Object.assign(document.createElement('a'), { href: url, download: `${rec.id}-figma-frames.zip` })
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  },
})

settingsSections.add({ id: 'ai', title: 'AI', order: 40, icon: () => aiIcon('spark', 16), render: aiSettings })
// The AI avatar and voice (R2-45): the look (drawn, or your photo as a 2D puppet) and who speaks the voice-over.
settingsSections.add({ id: 'ai-avatar', title: 'AI avatar and voice', order: 41, icon: () => aiIcon('spark', 16), render: avatarSettings })
// The avatar in place of the camera in the studio (R1-05), recorded as the camera track and labelled.
studioPlugins.add(avatarStudioPlugin)

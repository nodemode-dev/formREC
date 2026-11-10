/**
 * The text of a recording's prompt for an agent, in one place: formrec_agent_prompt, the player's Jira hand-off
 * (POST /api/integrations/agent-work-item/:id) and formrec_agent_prompt_to_jira all read it here. A prompt a person or
 * a model wrote for this target (provider other than the local template) wins; otherwise the local template is made
 * from the recording's material.
 */
import type { AiEngine } from './engine.js'
import { agentPrompt, steps } from './heuristic.js'
import type { Target } from './schema.js'

export async function agentPromptText(engine: Pick<AiEngine, 'read' | 'material'>, id: string, target: Target = 'claude'): Promise<string> {
  const saved = (await engine.read(id)).outputs['agent-prompt']
  if (saved && saved.provider !== 'local' && (saved.target ?? 'claude') === target) return saved.text
  const m = await engine.material(id)
  return agentPrompt(m, steps(m), target)
}

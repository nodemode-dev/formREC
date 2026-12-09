/**
 * The engage MCP tools: an agent reads and adds comments, reactions, tasks and CTAs, resolves threads, and reads
 * insights. The agent acts with the owner's rights (it runs on the owner's computer) under its own name, so what it
 * writes is marked as the agent's and notifies the owner like any comment.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { FeatureMcpDeps } from '../types.js'
import { REACTION_KINDS } from './model.js'
import { addComment, addCta, addReaction, addSuggestedCtas, addTask, editComment, editTask, getState, insightsFor, type EngageResult } from './handlers.js'
import { hub } from './hub.js'
import { EngageStore, type Viewer } from './store.js'

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }

const AGENT: Viewer = { id: 'agent', name: 'Agent', owner: true }

async function reply(work: () => Promise<unknown>): Promise<Result> {
  try {
    const value = await work()
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
  }
}

const rid = z.string().describe('the recording id (formrec_list gives them)')
const ms = z.number().int().min(0).describe('a time on the recording, in ms from its start')

export function engageTools(server: McpServer, deps: FeatureMcpDeps, store = new EngageStore(deps.library, deps.dataDir)): void {
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  server.registerTool('formrec_engagement', {
    title: 'Read a recording\'s comments, reactions, tasks and CTAs',
    description: 'Everything viewers left on one recording: comment threads (with timestamps, mentions and resolved state), reactions, tasks and call-to-action buttons. Use before answering or resolving comments.',
    inputSchema: { recordingId: rid, openOnly: z.boolean().optional().describe('only threads that are not resolved') },
    annotations: read,
  }, ({ recordingId, openOnly }) => reply(async () => {
    const state = await getState(store, AGENT, recordingId)
    return openOnly ? { ...state, comments: state.comments.filter((c) => !c.resolved && !state.comments.find((p) => p.id === c.parentId)?.resolved) } : state
  }))
  server.registerTool('formrec_comment_add', {
    title: 'Comment on a recording',
    description: 'Add a comment at a moment of a recording, or answer a thread with parentId. Write @Name to mention a person known in this library; they are notified.',
    inputSchema: { recordingId: rid, text: z.string().min(1).max(4000), atMs: ms.optional(), parentId: z.string().optional().describe('the comment this answers') },
    annotations: write,
  }, ({ recordingId, ...input }) => reply(() => addComment(store, AGENT, recordingId, input)))
  server.registerTool('formrec_comment_resolve', {
    title: 'Resolve or reopen a comment thread',
    description: 'Mark a comment thread resolved (or reopen it with resolved: false) once what it asked is handled.',
    inputSchema: { recordingId: rid, commentId: z.string(), resolved: z.boolean().default(true) },
    annotations: { ...write, idempotentHint: true },
  }, ({ recordingId, commentId, resolved }) => reply(() => editComment(store, AGENT, recordingId, commentId, { resolved })))
  server.registerTool('formrec_reaction_add', {
    title: 'React to a moment of a recording',
    description: `Pin a reaction to a moment of a recording. Kinds: ${REACTION_KINDS.join(', ')}.`,
    inputSchema: { recordingId: rid, kind: z.enum(REACTION_KINDS), atMs: ms },
    annotations: write,
  }, ({ recordingId, ...input }) => reply(() => addReaction(store, AGENT, recordingId, input)))
  server.registerTool('formrec_task_add', {
    title: 'Add a task to a recording',
    description: 'Add a task (an action item viewers can check off), optionally at a moment of the recording.',
    inputSchema: { recordingId: rid, text: z.string().min(1).max(400), atMs: ms.optional() },
    annotations: write,
  }, ({ recordingId, ...input }) => reply(() => addTask(store, AGENT, recordingId, input)))
  server.registerTool('formrec_task_done', {
    title: 'Check a task off',
    description: 'Mark a recording\'s task done, or not done with done: false.',
    inputSchema: { recordingId: rid, taskId: z.string(), done: z.boolean().default(true) },
    annotations: { ...write, idempotentHint: true },
  }, ({ recordingId, taskId, done }) => reply(() => editTask(store, AGENT, recordingId, taskId, { done })))
  server.registerTool('formrec_cta_add', {
    title: 'Add a call-to-action button',
    description: 'Add a button with a label and an http(s) URL to a recording: shown for the whole recording (show: whole), at its end (end), or between startMs and endMs (window).',
    inputSchema: {
      recordingId: rid, label: z.string().min(1).max(60), url: z.string().url(),
      show: z.enum(['whole', 'end', 'window']).optional(), startMs: ms.optional(), endMs: ms.optional(),
      style: z.enum(['primary', 'secondary', 'outline']).optional(),
    },
    annotations: write,
  }, ({ recordingId, ...input }) => reply(() => addCta(store, AGENT, recordingId, input)))
  server.registerTool('formrec_cta_suggest', {
    title: 'Suggest CTAs from the pages visited',
    description: 'Add suggested CTAs, turned off until the owner accepts them, for the pages the recording visited (shown while each page was open) and links in its narration.',
    inputSchema: { recordingId: rid },
    annotations: write,
  }, ({ recordingId }) => reply(() => addSuggestedCtas(store, AGENT, recordingId)))
  server.registerTool('formrec_insights', {
    title: 'Read viewing insights',
    description: 'Views, unique viewers, completion rate, average watch time, CTA click rate, per-viewer rows and a watch heatmap for one recording; without recordingId, the library\'s insights hub (views over time, spotlight, every recording).',
    inputSchema: { recordingId: rid.optional(), days: z.number().int().min(7).max(365).optional() },
    annotations: read,
  }, ({ recordingId, days }) => reply(() => (recordingId ? insightsFor(store, recordingId) : hub(store, days ?? 90))))
}

export type { EngageResult }

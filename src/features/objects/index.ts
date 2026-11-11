/**
 * The objects feature: FormRec's counterpart of Loom MCP V2's object-based tools (Atlassian Rovo MCP, 23 October 2026),
 * one tool set for async videos and meeting recordings. It has no routes and no storage of its own; the tools read
 * and write through the library, share, engage, transcripts and ai features (handlers.ts). MCP tools:
 *   formrec_objects_list       browse recordings of every kind (listLoomObjects)
 *   formrec_objects_content    up to 20 recordings in one call: title, summary, chapters, transcript text, comments,
 *                              tasks, links, meeting details, share link, dev log, agent prompt (getLoomObjectsContent)
 *   formrec_object_share       share with specific people, with a note (shareLoomObject)
 *   formrec_object_interact    a comment or a reaction at a moment (addLoomInteraction)
 *   formrec_folder_create      create a folder, optionally nested or in a space, optionally filling it (createLoomObjectFolder)
 *   formrec_folder_update      rename a folder or move it under another
 *   formrec_folder_delete      delete a folder (its recordings go back to the top of the library)
 * Putting recordings in a folder is formrec_library_move, listing folders formrec_library_folders, renaming a recording
 * formrec_rename, visibility formrec_share_settings.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { DESTRUCTIVE, READ_ONLY, UPDATES, WRITES, reply } from '../../mcp/reply.js'
import { REACTION_KINDS } from '../engage/model.js'
import { ORG_ID, REC_ID } from '../library/model.js'
import type { Feature, FeatureMcpDeps } from '../types.js'
import { COMPONENTS, DEFAULT_COMPONENTS, MAX_BATCH, TRANSCRIPT_CHARS, folderCreate, folderDelete, folderUpdate, interact, listObjects, objectsContent, shareObject } from './handlers.js'

const rid = z.string().regex(REC_ID).describe('recording id from formrec_objects_list')

const Folder = z.object({ id: z.string(), name: z.string(), parentId: z.string().optional(), spaceId: z.string().optional(), createdAt: z.string() }).passthrough()

const ListOutput = {
  objects: z.array(z.object({
    id: z.string(), title: z.string(), kind: z.enum(['video', 'meeting']), via: z.string().optional().describe('for a meeting: this-computer, notetaker or zoom'),
    source: z.enum(['person', 'agent']), createdAt: z.string(), durationMs: z.number(), chapters: z.number().int(),
    folder: z.string().optional(), spaces: z.array(z.string()), tags: z.array(z.string()), shared: z.boolean(), privacy: z.string().optional(),
  })).describe('newest first'),
  count: z.number().int(),
  total: z.number().int().describe('how many match before paging'),
  nextCursor: z.string().optional().describe('pass as cursor for the next page; absent on the last page'),
}

const Part = z.object({ status: z.enum(['ready', 'empty', 'unavailable']), value: z.unknown().optional(), reason: z.string().optional() })

const ContentOutput = {
  objects: z.array(z.object({
    id: z.string(), status: z.enum(['ok', 'not_found', 'trashed']), error: z.string().optional(),
    title: z.string().optional(), kind: z.enum(['video', 'meeting']).optional(), via: z.string().optional(), source: z.string().optional(),
    createdAt: z.string().optional(), durationMs: z.number().optional(),
    content: z.record(z.string(), Part).optional().describe('one entry per requested component, each with its own status'),
  })).describe('one result per requested id, in the order asked'),
  requested: z.number().int(),
  found: z.number().int(),
  components: z.array(z.string()),
}

const ShareOutput = {
  id: z.string(), title: z.string(), privacy: z.string(), people: z.array(z.string()), added: z.array(z.string()),
  links: z.array(z.string()), note: z.string(),
}

const InteractOutput = { type: z.enum(['comment', 'reaction']), kind: z.enum(['video', 'meeting']), comment: z.record(z.string(), z.unknown()).optional(), reaction: z.record(z.string(), z.unknown()).optional() }

export function objectsTools(server: McpServer, deps: FeatureMcpDeps): void {
  server.registerTool('formrec_objects_list', {
    title: 'List recordings and meeting recordings',
    description: 'Browse everything recorded or imported, videos and meeting recordings together (a meeting is a studio take marked as a meeting, a notetaker run or a Zoom import). Filter by kind, scope (shared: has a share link; unshared), folder, space, tag, who made it (person or agent), created date range and words in the title or summary; newest first, paged with cursor. Use the ids with formrec_objects_content. Recordings other people published to a relay are formrec_relay_shared_with_me.',
    inputSchema: {
      kind: z.enum(['any', 'video', 'meeting']).default('any'),
      scope: z.enum(['all', 'shared', 'unshared']).default('all'),
      folder: z.string().regex(ORG_ID).optional().describe('a folder id from formrec_library_folders'),
      space: z.string().regex(ORG_ID).optional(),
      tag: z.string().max(60).optional(),
      source: z.enum(['person', 'agent']).optional(),
      createdAfter: z.string().max(40).optional().describe('ISO date, for example 2026-10-01'),
      createdBefore: z.string().max(40).optional(),
      query: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(100).default(25),
      cursor: z.string().max(20).optional(),
    },
    outputSchema: ListOutput,
    annotations: READ_ONLY,
  }, (input) => reply(() => listObjects(deps, input), { structured: true }))
  server.registerTool('formrec_objects_content', {
    title: 'Get the content of several recordings at once',
    description: `The content of up to ${MAX_BATCH} recordings (videos or meeting recordings) in one call, one result per id in the order asked, each with its own status (ok, not_found, or trashed for a recording in the Trash, which has no content) so one bad id never fails the rest. Ask for components with include (default ${DEFAULT_COMPONENTS.join(', ')}): ${COMPONENTS.join(', ')}. Every component has its own status: ready, empty (nothing made yet, with the reason) or unavailable (it failed, with the reason). transcript is plain text with [m:ss] marks, cut at maxTranscriptChars (default ${TRANSCRIPT_CHARS}); for a longer one use formrec_get_transcript. meeting adds the meeting's attendees, recap and action items; dev_log the console errors and failed requests the browser extension captured; agent_prompt the recording as a task prompt for an agent.`,
    inputSchema: {
      ids: z.array(z.string().max(100)).min(1).max(MAX_BATCH).describe('recording ids, from formrec_objects_list'),
      include: z.array(z.enum(COMPONENTS)).max(COMPONENTS.length).optional(),
      maxTranscriptChars: z.number().int().min(500).max(200_000).optional(),
      target: z.enum(['claude', 'cursor', 'codex']).optional().describe('for agent_prompt'),
    },
    outputSchema: ContentOutput,
    annotations: READ_ONLY,
  }, (input) => reply(() => objectsContent(deps, input), { structured: true }))
  server.registerTool('formrec_object_share', {
    title: 'Share a recording with specific people',
    description: 'Share a video or meeting recording with the people named, by email, with an optional note shown above it: makes (or changes) the share a people share, keeping the people already on it, and returns the link. Only those people can watch; they sign in with an email link or a one-time code. This does not change the recording\'s other share settings (formrec_share_settings does). Invitation emails are sent by the running FormRec app when Settings, Email is set up; give the person the link as well.',
    inputSchema: { id: rid, people: z.array(z.string().email()).min(1).max(50), message: z.string().max(500).optional(), expiresInDays: z.number().int().min(0).max(3650).optional() },
    outputSchema: ShareOutput,
    annotations: UPDATES,
  }, (input) => reply(() => shareObject(deps, input), { structured: true }))
  server.registerTool('formrec_object_interact', {
    title: 'Comment or react on a recording',
    description: `Add a comment (type "comment", with text) or a reaction (type "reaction", with reaction: ${REACTION_KINDS.join(', ')}) at a moment of a video or a meeting recording, atMs from its start. A comment may answer a thread with parentId. The same as formrec_comment_add and formrec_reaction_add in one tool.`,
    inputSchema: { id: rid, type: z.enum(['comment', 'reaction']), text: z.string().min(1).max(4000).optional(), reaction: z.enum(REACTION_KINDS).optional(), atMs: z.number().int().min(0).optional(), parentId: z.string().optional() },
    outputSchema: InteractOutput,
    annotations: WRITES,
  }, (input) => reply(() => interact(deps, input), { structured: true }))
  server.registerTool('formrec_folder_create', {
    title: 'Create a library folder',
    description: 'Create a folder, at the top of the library, inside another folder (parent) or in a space; give ids to move those recordings into it straight away. Returns the folder with its id for formrec_library_move and formrec_objects_list.',
    inputSchema: { name: z.string().min(1).max(120), parent: z.string().regex(ORG_ID).optional(), space: z.string().regex(ORG_ID).optional(), ids: z.array(z.string().regex(REC_ID)).max(500).optional() },
    outputSchema: { folder: Folder, moved: z.array(z.string()) },
    annotations: WRITES,
  }, (input) => reply(() => folderCreate(deps, input), { structured: true }))
  server.registerTool('formrec_folder_update', {
    title: 'Rename or move a library folder',
    description: 'Rename a folder, move it under another folder (parent), or to the top of its library or space (parent null). A folder stays in its library or space, and never goes inside itself.',
    inputSchema: { id: z.string().regex(ORG_ID), name: z.string().min(1).max(120).optional(), parent: z.string().regex(ORG_ID).nullable().optional() },
    outputSchema: { folder: Folder },
    annotations: UPDATES,
  }, (input) => reply(() => folderUpdate(deps, input), { structured: true }))
  server.registerTool('formrec_folder_delete', {
    title: 'Delete a library folder',
    description: 'Delete a folder and its subfolders. No recording is deleted: they go back to the top of the library. confirm must repeat the folder id.',
    inputSchema: { id: z.string().regex(ORG_ID), confirm: z.string().describe('the folder id again') },
    outputSchema: { deleted: z.array(z.string()).describe('the ids of the folders removed, the folder first') },
    annotations: DESTRUCTIVE,
  }, (input) => reply(() => folderDelete(deps, input), { structured: true }))
}

export const feature: Feature = { id: 'objects', mcp: objectsTools }

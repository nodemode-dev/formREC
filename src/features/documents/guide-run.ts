/**
 * One entry for a guide, shared by documents' route (POST /api/documents/guide/:id) and the MCP tool formrec_picture_guide
 * (formrec_guide is the core tool that teaches an agent to write walkthroughs, so the name was taken):
 * a file (html, markdown zip, pdf) or a published page (form.md, Confluence).
 */
import { z } from 'zod'
import type { Library } from '../../store/library.js'
import { readConnections } from '../integrations/connections.js'
import { exportGuide, GuideError, prepareGuide, type GuideFile } from './guide.js'
import { publishGuideToConfluence, publishGuideToFormmd, type GuidePublished } from './guide-publish.js'

export const GuideRequestSchema = z.object({
  format: z.enum(['html', 'markdown', 'pdf', 'formmd', 'confluence']).default('html'),
  /** Take the pictures again from the recording (the owner's edits to words and hotspots are kept). */
  rebuild: z.boolean().default(false),
})
export type GuideRequest = z.infer<typeof GuideRequestSchema>

export type GuideResult = ({ kind: 'file' } & GuideFile) | ({ kind: 'page' } & GuidePublished)

export async function runGuide(library: Library, id: string, request: GuideRequest, now = new Date()): Promise<GuideResult> {
  const rec = await library.get(id)
  if (!rec) throw new GuideError(404, `no recording ${id}`)
  if (request.format === 'html' || request.format === 'markdown' || request.format === 'pdf') {
    return { kind: 'file', ...(await exportGuide(library, rec, request.format, { rebuild: request.rebuild })) }
  }
  const connections = await readConnections(library.dataDir)
  const guide = await prepareGuide(library, rec, { rebuild: request.rebuild })
  try {
    const page = request.format === 'formmd'
      ? await publishGuideToFormmd(library.dataDir, connections, guide, now)
      : await publishGuideToConfluence(library.dataDir, connections, guide, now)
    return { kind: 'page', ...page }
  } finally {
    await guide.done()
  }
}

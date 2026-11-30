/**
 * The studio's microphone and camera lists as agents see them, and the one way an agent asks the open studio to
 * rebuild them (formrec_studio_refresh_devices). The studio is a page, so the request is a small file in the studio
 * feature's folder that the page polls (GET /api/studio/devices/request); the page answers with what it found
 * (PUT /api/studio/devices). Only labels and the chosen flag are kept: no device ids, nothing that identifies the
 * hardware beyond the names the browser shows the person.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../features/store.js'

const ID = 'studio'
const REPORT = 'devices'
const REQUEST = 'devices-request'
/** A request the studio has not picked up within this time is dropped, so a studio opened later never acts on it. */
export const REQUEST_TTL_MS = 30_000
/** How long the tool waits for the studio's answer: two polls of the page and a permission prompt. */
export const ANSWER_WAIT_MS = 12_000

const DeviceSchema = z.object({ label: z.string().max(200), chosen: z.boolean().default(false) })
export const DevicesReportSchema = z.object({
  requestId: z.string().max(64).optional(),
  mics: z.array(DeviceSchema).max(64),
  cameras: z.array(DeviceSchema).max(64),
  cameraInUse: z.boolean().default(false),
  permission: z.enum(['granted', 'needed', 'refused', 'unavailable']),
  text: z.string().max(300).default(''),
  reportedAt: z.string().optional(),
})
export type DevicesReport = z.infer<typeof DevicesReportSchema>

export const DevicesRequestSchema = z.object({ id: z.string().max(64), askPermission: z.boolean().default(false), at: z.string() })
export type DevicesRequest = z.infer<typeof DevicesRequestSchema>
export const RefreshInputSchema = z.object({ askPermission: z.boolean().default(false) })

export function readReport(dataDir: string): Promise<DevicesReport | undefined> {
  return readFeatureJson(dataDir, ID, REPORT, DevicesReportSchema)
}

export function writeReport(dataDir: string, report: DevicesReport, now: Date): Promise<DevicesReport> {
  return writeFeatureJson(dataDir, ID, REPORT, DevicesReportSchema, { ...report, reportedAt: now.toISOString() })
}

export function writeRequest(dataDir: string, askPermission: boolean, now: Date): Promise<DevicesRequest> {
  return writeFeatureJson(dataDir, ID, REQUEST, DevicesRequestSchema, { id: randomUUID(), askPermission, at: now.toISOString() })
}

/** The request still waiting for the studio, or undefined when there is none or it is older than REQUEST_TTL_MS. */
export async function pendingRequest(dataDir: string, now: Date): Promise<DevicesRequest | undefined> {
  const request = await readFeatureJson(dataDir, ID, REQUEST, DevicesRequestSchema)
  if (!request) return undefined
  const age = now.getTime() - Date.parse(request.at)
  return age >= 0 && age <= REQUEST_TTL_MS ? request : undefined
}

export interface RefreshOutcome {
  refreshed: boolean
  reason?: string
  devices?: DevicesReport
}

/** Ask the open studio to rebuild its lists and wait for its answer; without one, say so and give the last report. */
export async function requestRefresh(
  dataDir: string,
  input: { askPermission?: boolean },
  opts: { now?: () => Date; waitMs?: number; everyMs?: number; signal?: AbortSignal } = {},
): Promise<RefreshOutcome> {
  const now = opts.now ?? (() => new Date())
  const request = await writeRequest(dataDir, input.askPermission === true, now())
  const until = Date.now() + (opts.waitMs ?? ANSWER_WAIT_MS)
  while (Date.now() < until && !opts.signal?.aborted) {
    await new Promise((r) => setTimeout(r, opts.everyMs ?? 250))
    const report = await readReport(dataDir).catch(() => undefined)
    if (report?.requestId === request.id) return { refreshed: true, devices: report }
  }
  const last = await readReport(dataDir).catch(() => undefined)
  return {
    refreshed: false,
    reason: 'The studio did not answer: open the FormRec studio (Record) on this computer, then ask again.',
    ...(last ? { devices: last } : {}),
  }
}

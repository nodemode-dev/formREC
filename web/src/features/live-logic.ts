/**
 * Live streaming's client logic, pure so tests run it in Node: what the record bar's indicator says for a stream's
 * status (the shape of GET /api/live/:sessionId), and the reason of a failure kept short.
 */
export type ChipState = 'off' | 'connecting' | 'live' | 'reconnecting' | 'failed' | 'stopped'

export interface DestinationStatus { id: string; name: string; state: string; reason?: string; secondsSent: number; attempts: number }
export interface StreamStatus { sessionId: string; state: 'starting' | 'live' | 'reconnecting' | 'failed' | 'stopped'; reason?: string; height: number; destinations: DestinationStatus[] }
export interface LiveReply { active: boolean; status?: StreamStatus; error?: string }

export interface Chip { state: ChipState; text: string; title: string }

const mmss = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`

/** The seconds the most advanced destination has been sent. */
export function secondsSent(status: StreamStatus): number {
  return status.destinations.reduce((n, d) => Math.max(n, d.secondsSent), 0)
}

/** What the indicator shows. `any` is whether any destination is saved: with none and no stream there is nothing to say. */
export function chipFor(reply: LiveReply | undefined): Chip {
  const status = reply?.status
  if (!status) return reply?.error ? { state: 'failed', text: `Live failed: ${reply.error}`, title: reply.error } : { state: 'off', text: 'Live off', title: 'Not streaming' }
  const sent = mmss(secondsSent(status))
  const names = status.destinations.map((d) => `${d.name}: ${d.state}${d.reason ? ` (${d.reason})` : ''}`).join('\n')
  if (status.state === 'live') return { state: 'live', text: `Live ${sent}`, title: names }
  if (status.state === 'starting') return { state: 'connecting', text: 'Live: connecting', title: names || 'Connecting' }
  if (status.state === 'reconnecting') return { state: 'reconnecting', text: 'Live: reconnecting', title: names }
  if (status.state === 'failed') return { state: 'failed', text: `Live failed: ${status.reason ?? status.destinations[0]?.reason ?? 'no connection'}`, title: `${status.reason ?? ''}\n${names}`.trim() }
  return { state: 'stopped', text: `Live ended ${sent}`, title: names }
}

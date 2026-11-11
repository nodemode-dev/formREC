/**
 * <data>/recordings/<id>/meetings.json: which meeting a recording is, how it was recorded and what the person was told.
 * Written by the notetaker (and by the studio's meeting recordings through PUT /api/meetings/recordings/:id), read by the
 * recap, the recap email and the player's Meeting panel.
 */
import { z } from 'zod'

export const MeetingFileSchema = z.object({
  meetings: z.literal(1),
  via: z.enum(['notetaker', 'this-computer']),
  title: z.string().max(300),
  link: z.string().max(2000).optional(),
  product: z.string().max(80).optional(),
  notetakerName: z.string().max(80).optional(),
  meetingId: z.string().regex(/^m-[a-f0-9]{16}$/).optional(),
  organizer: z.string().max(200).optional(),
  attendees: z.array(z.string().max(320)).max(200).default([]),
  startedAt: z.string(),
  ended: z.enum(['meeting-ended', 'alone', 'stopped', 'max-time', 'page-closed', 'left']).optional(),
  consent: z.object({ posted: z.boolean().default(false), message: z.string().max(1000).optional(), noticeShown: z.boolean().optional() }).default({ posted: false }),
  hasAudio: z.boolean().optional(),
  /** The recap written after the meeting (recap.ts). */
  recap: z.object({ at: z.string(), file: z.literal('meeting-recap.md'), emailed: z.object({ to: z.array(z.string()), via: z.string(), at: z.string() }).optional(), emailNote: z.string().max(300).optional() }).optional(),
})
export type MeetingFile = z.infer<typeof MeetingFileSchema>

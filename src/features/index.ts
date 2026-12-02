/**
 * Every feature, in the order their routes are tried and their tools registered. One line per feature: a feature's
 * work stays inside src/features/<id>/, so adding to it never touches this list.
 */
import type { Feature } from './types.js'
import { feature as studio } from './studio/index.js'
import { feature as effects } from './effects/index.js'
import { feature as annotate } from './annotate/index.js'
import { feature as edit } from './edit/index.js'
import { feature as transcripts } from './transcripts/index.js'
import { feature as ai } from './ai/index.js'
import { feature as share } from './share/index.js'
import { feature as engage } from './engage/index.js'
import { feature as library } from './library/index.js'
import { feature as documents } from './documents/index.js'
import { feature as workspace } from './workspace/index.js'
import { feature as integrations } from './integrations/index.js'
import { feature as mail } from './mail/index.js'
import { feature as extension } from './extension/index.js'
import { feature as desktop } from './desktop/index.js'
import { feature as agents } from './agents/index.js'
import { feature as runner } from './runner/index.js'
import { feature as phone } from './phone/index.js'
import { feature as tunnel } from './tunnel/index.js'
import { feature as relay } from './relay/index.js'
import { feature as meetings } from './meetings/index.js'
import { feature as analytics } from './analytics/index.js'
import { feature as wtdiff } from './wtdiff/index.js'
import { feature as teamsync } from './teamsync/index.js'
import { feature as zoom } from './zoom/index.js'
import { feature as interactive } from './interactive/index.js'
import { feature as live } from './live/index.js'
import { feature as objects } from './objects/index.js'
import { feature as autozoom } from './autozoom/index.js'
import { feature as keycast } from './keycast/index.js'
import { feature as redact } from './redact/index.js'
import { feature as clips } from './clips/index.js'
import { feature as variants } from './variants/index.js'
import { feature as voiceover } from './voiceover/index.js'

export const FEATURES: readonly Feature[] = [
  studio,
  effects,
  annotate,
  edit,
  transcripts,
  ai,
  share,
  engage,
  library,
  documents,
  workspace,
  integrations,
  mail,
  extension,
  desktop,
  agents,
  runner,
  phone,
  tunnel,
  relay,
  meetings,
  analytics,
  wtdiff,
  teamsync,
  zoom,
  interactive,
  live,
  objects,
  autozoom,
  keycast,
  redact,
  clips,
  variants,
  voiceover,
]

/** The per-recording files features add to the media route, as one test. */
export function featureFile(name: string): boolean {
  return FEATURES.some((f) => f.files?.test(name) === true)
}

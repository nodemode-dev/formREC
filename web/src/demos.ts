/** The demos that ship inside FormRec: finished recordings under /demos/<id>/, opened in the player, never in the library. */
export interface Demo {
  id: string
  title: string
  line: string
  /** The demo ships viewer comments (comments.json), shown read only in the player's Comments tab. */
  comments?: boolean
}

export const DEMOS: Demo[] = [
  { id: 'formvis-walkthrough', title: 'A FormVis walkthrough, narrated', line: 'FormVis on the screen track, a narrator in the bubble, chapters per tool, captions and viewer comments.', comments: true },
  { id: 'formportal-walkthrough', title: 'A FormPortal walkthrough, narrated', line: 'Installing and updating Form apps with FormPortal: screen, narrator and soundtrack each on their own track.', comments: true },
  { id: 'self-tour', title: 'A tour of FormREC', line: 'A walkthrough an agent made with no person: chapters linked to the UI and the code.' },
  { id: 'studio-guest', title: 'A studio take with a guest', line: 'The host and a guest on this network, every camera and microphone on its own track.' },
  { id: 'podcast-episode', title: 'A podcast episode with two speakers', line: 'A short show with a host and a guest: each voice and camera on its own track, a chapter per part.' },
]

export function demoFile(id: string, file: string): string {
  return `/demos/${encodeURIComponent(id)}/${file}`
}

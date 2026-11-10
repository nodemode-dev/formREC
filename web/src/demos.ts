/** The demos that ship inside FormRec: finished recordings under /demos/<id>/, opened in the player, never in the library. */
export interface Demo {
  id: string
  title: string
  line: string
}

export const DEMOS: Demo[] = [
  { id: 'self-tour', title: 'A tour of FormRec', line: 'A walkthrough an agent made with no person: chapters linked to the UI and the code.' },
  { id: 'studio-guest', title: 'A studio take with a guest', line: 'The host and a guest on this network, every camera and microphone on its own track.' },
]

export function demoFile(id: string, file: string): string {
  return `/demos/${encodeURIComponent(id)}/${file}`
}

/** The open studio, for the commands and shortcuts registered in web/src/features/studio.ts (R1-52). */
import type { StudioCommand } from './studio-logic.js'

export type StudioHandle = Partial<Record<StudioCommand, () => void | Promise<void>>>

let active: StudioHandle | undefined
let mic: (() => MediaStream | undefined) | undefined

export function setStudioMic(read: (() => MediaStream | undefined) | undefined): void {
  mic = read
}

export function studioMic(): MediaStream | undefined {
  return mic?.()
}

export function setActiveStudio(handle: StudioHandle | undefined): void {
  active = handle
}

/** What closing the window asks about a recording that is running or not saved yet. */
export interface Unsaved { title: string; intro: string; stay: string }

const unsavedReads = new Set<() => Unsaved | undefined>()

export function watchUnsaved(read: () => Unsaved | undefined): () => void {
  unsavedReads.add(read)
  return () => { unsavedReads.delete(read) }
}

/** The newest answer first: a take whose picture is a phone has words of its own, added after the studio's. */
export function unsavedRecording(): Unsaved | undefined {
  for (const read of [...unsavedReads].reverse()) {
    const found = read()
    if (found) return found
  }
  return undefined
}

/** Run a studio command on the open studio; false when no studio is open or it does not take that command. */
export function runStudio(id: StudioCommand): boolean {
  const run = active?.[id]
  if (!run) return false
  void Promise.resolve(run()).catch(() => undefined)
  return true
}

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

/** Run a studio command on the open studio; false when no studio is open or it does not take that command. */
export function runStudio(id: StudioCommand): boolean {
  const run = active?.[id]
  if (!run) return false
  void Promise.resolve(run()).catch(() => undefined)
  return true
}

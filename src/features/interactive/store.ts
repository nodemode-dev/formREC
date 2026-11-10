/**
 * A recording's demo on disk: interactive.json through features/store.ts (atomic, private, sealed on a relay).
 * Pictures sit beside it under their fixed names (model.ts IMAGE_NAME).
 */
import type { Library } from '../../store/library.js'
import { readSidecar, removeSidecar, writeSidecar } from '../store.js'
import { DemoSchema, FEATURE_ID, type Demo } from './model.js'

export const readDemo = (library: Library, id: string): Promise<Demo | undefined> => readSidecar(library, id, FEATURE_ID, DemoSchema)
export const writeDemo = (library: Library, id: string, demo: Demo): Promise<Demo> => writeSidecar(library, id, FEATURE_ID, DemoSchema, demo)
export const removeDemo = (library: Library, id: string): Promise<void> => removeSidecar(library, id, FEATURE_ID)

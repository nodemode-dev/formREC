/**
 * The redact feature's one switch: whether a walkthrough recording covers what looks secret on the page by itself
 * (the runner option autoRedact, src/runner/redact.ts). On unless the owner turns it off. It is kept in
 * <data>/redact/settings.json; `formrec record --no-redact` and the MCP record tool's autoRedact answer for one
 * recording and win over this switch. The walkthrough's own `redact` targets and the masker for typed secrets are not
 * part of the switch: they are covered either way.
 */
import { z } from 'zod'
import { readFeatureJson, writeFeatureJson } from '../store.js'

const FEATURE = 'redact'
export const RedactSettingsSchema = z.object({ autoRedact: z.boolean().default(true) }).strict()
export type RedactSettings = z.infer<typeof RedactSettingsSchema>

export async function readRedactSettings(dataDir: string): Promise<RedactSettings> {
  return (await readFeatureJson(dataDir, FEATURE, 'settings', RedactSettingsSchema).catch(() => undefined)) ?? { autoRedact: true }
}

export async function writeRedactSettings(dataDir: string, patch: Partial<RedactSettings>): Promise<RedactSettings> {
  const next = RedactSettingsSchema.parse({ ...(await readRedactSettings(dataDir)), ...patch })
  return writeFeatureJson(dataDir, FEATURE, 'settings', RedactSettingsSchema, next)
}

/** What a recording uses: the one-recording choice when there is one, else the owner's switch (on by default). */
export async function autoRedactFor(dataDir: string, choice?: boolean): Promise<boolean> {
  return choice ?? (await readRedactSettings(dataDir)).autoRedact
}

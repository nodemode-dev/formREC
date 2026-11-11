/**
 * Caption translation (R2-26) goes through the ai feature's provider, when one is configured. The contract the ai
 * feature implements in src/features/ai/provider.ts:
 *
 *   export async function translate(text: string[], to: string, opts?: { dataDir?: string; from?: string }): Promise<string[]>
 *
 * - returns one translated string per input string, in order (same length);
 * - `to` and `from` are language codes like "es" or "pt-br";
 * - throws an error whose `code` is 'not-configured' when no provider is set up (no key, AI turned off).
 *
 * Until that module exists (or when it throws not-configured), translation answers "not configured" cleanly.
 */
export type TranslateFn = (text: string[], to: string, opts?: { dataDir?: string; from?: string }) => Promise<string[]>

export class NotConfigured extends Error {
  readonly code = 'not-configured'
  constructor(message = 'Translation needs an AI provider: set one up in Settings, AI.') {
    super(message)
  }
}

let override: TranslateFn | null | undefined

/** Tests set a translator (or null for "none"); undefined goes back to the ai feature's provider. */
export function setTranslator(fn: TranslateFn | null | undefined): void {
  override = fn
}

async function provider(): Promise<TranslateFn | undefined> {
  if (override !== undefined) return override ?? undefined
  // A path in a variable: this branch builds without the ai feature's module, and loads it when it is there.
  const spec = '../ai/provider.js'
  try {
    const mod = (await import(spec)) as { translate?: unknown }
    return typeof mod.translate === 'function' ? (mod.translate as TranslateFn) : undefined
  } catch {
    return undefined
  }
}

export async function translatorReady(): Promise<boolean> {
  return (await provider()) !== undefined
}

/** Translate in batches of 50 lines; throws NotConfigured when there is no provider. */
export async function translateLines(lines: string[], to: string, opts: { dataDir?: string; from?: string } = {}): Promise<string[]> {
  const fn = await provider()
  if (!fn) throw new NotConfigured()
  const out: string[] = []
  for (let i = 0; i < lines.length; i += 50) {
    const batch = lines.slice(i, i + 50)
    let done: string[]
    try {
      done = await fn(batch, to, opts)
    } catch (error) {
      if ((error as { code?: string })?.code === 'not-configured') throw new NotConfigured((error as Error).message || undefined)
      throw error
    }
    if (!Array.isArray(done) || done.length !== batch.length || done.some((t) => typeof t !== 'string')) {
      throw new Error('the AI provider gave back a different number of lines')
    }
    out.push(...done.map((t) => t.slice(0, 5000)))
  }
  return out
}

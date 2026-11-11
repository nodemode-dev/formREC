/**
 * The walkthrough script: what an agent (or a person, by hand) writes to
 * describe a tour of a UI. Each step says something, optionally does one
 * thing in the page, and points at the UI and the code it is about.
 */
import { z } from 'zod'

export const TargetSchema = z
  .object({
    selector: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    role: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    /** The form control whose label reads this (getByLabel). */
    label: z.string().min(1).optional(),
    placeholder: z.string().min(1).optional(),
    /** data-testid. */
    testId: z.string().min(1).optional(),
    /** Match text, name, label and placeholder exactly instead of as a case-insensitive substring. */
    exact: z.boolean().optional(),
    /** Which match to use when several do; 0 is the first (the default). */
    nth: z.number().int().min(0).max(999).optional(),
  })
  .refine((t) => Boolean(t.selector || t.text || t.role || t.label || t.placeholder || t.testId), {
    message: 'a target needs a selector, a text or a role (or a label, a placeholder or a testId)',
  })

/**
 * A secret by name: the value comes from the environment variable FORMREC_SECRET_<NAME> or the person's secrets file
 * (<data>/runner/secrets.json), never from the walkthrough, and is masked in the video, captions and saved files.
 */
export const SecretRefSchema = z.object({
  secret: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'secret names are letters, digits and underscores'),
})

const UPLOAD_NAME = z
  .string()
  .min(1)
  .max(200)
  .refine((n) => !n.split(/[\\/]+/).includes('..') && !/^([\\/]|[A-Za-z]:)/.test(n), {
    message: 'upload files are named relative to the upload folder, without ..',
  })

const MS = z.number().int().min(0).max(60_000)

export const ActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('goto'), url: z.string().describe('relative to baseUrl; empty opens baseUrl itself') }),
  z.object({ kind: z.literal('click'), target: TargetSchema, button: z.enum(['left', 'right', 'middle']).optional() }),
  z.object({ kind: z.literal('dblclick'), target: TargetSchema }),
  z.object({ kind: z.literal('hover'), target: TargetSchema }),
  z
    .object({
      kind: z.literal('fill'),
      target: TargetSchema,
      value: z.string().max(10_000).optional(),
      secret: SecretRefSchema.shape.secret.optional(),
      /** Clear the field before typing (default true). */
      clear: z.boolean().optional(),
    })
    .refine((a) => (a.value === undefined) !== (a.secret === undefined), { message: 'fill needs a value or a secret, not both' }),
  z
    .object({
      kind: z.literal('select'),
      target: TargetSchema,
      value: z.string().optional(),
      label: z.string().optional(),
      values: z.array(z.string()).min(1).max(50).optional(),
    })
    .refine((a) => [a.value, a.label, a.values].filter((v) => v !== undefined).length === 1, {
      message: 'select needs exactly one of value, label or values',
    }),
  z.object({ kind: z.literal('check'), target: TargetSchema }),
  z.object({ kind: z.literal('uncheck'), target: TargetSchema }),
  z.object({ kind: z.literal('upload'), target: TargetSchema, files: z.array(UPLOAD_NAME).min(1).max(10) }),
  z.object({ kind: z.literal('drag'), target: TargetSchema, to: TargetSchema }),
  z.object({
    kind: z.literal('press'),
    key: z.string().min(1).max(64).describe('a key or chord, e.g. Enter, Control+A, Shift+Tab'),
    target: TargetSchema.optional(),
    times: z.number().int().min(1).max(50).optional(),
  }),
  z.object({
    kind: z.literal('type'),
    text: z.string().max(10_000).describe('typed into whatever has focus'),
  }),
  z.object({
    kind: z.literal('scroll'),
    target: TargetSchema.optional(),
    /** Scroll the page by this many pixels instead of bringing a target into view. */
    by: z.object({ x: z.number().int().min(-20_000).max(20_000).default(0), y: z.number().int().min(-20_000).max(20_000) }).optional(),
  }).refine((a) => Boolean(a.target) !== Boolean(a.by), { message: 'scroll needs a target or by, not both' }),
  z.object({ kind: z.literal('wait'), ms: MS }),
  z
    .object({
      kind: z.literal('waitFor'),
      target: TargetSchema.optional(),
      state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional(),
      text: z.string().min(1).optional(),
      url: z.string().min(1).optional().describe('a substring of the address to wait for'),
      networkIdle: z.boolean().optional(),
      timeoutMs: MS.optional(),
    })
    .refine((a) => Boolean(a.target || a.text || a.url || a.networkIdle), {
      message: 'waitFor needs a target, a text, a url or networkIdle',
    }),
  z.object({
    kind: z.literal('dialog'),
    /** How the next browser dialogs (alert, confirm, prompt, beforeunload) are answered, from now on. */
    response: z.enum(['accept', 'dismiss']),
    promptText: z.string().max(1000).optional(),
  }),
  z.object({
    kind: z.literal('tab'),
    /** Switch to the newest tab, the one before, or a tab whose address contains url; close the current one. */
    to: z.enum(['newest', 'previous', 'first']).optional(),
    url: z.string().min(1).optional(),
    close: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('back') }),
  z.object({ kind: z.literal('forward') }),
  z.object({ kind: z.literal('reload') }),
])

export const CodeAnchorSchema = z
  .object({
    path: z.string().min(1),
    line: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    symbol: z.string().min(1).optional(),
    note: z.string().optional(),
  })
  .refine((a) => a.endLine === undefined || (a.line !== undefined && a.endLine >= a.line), {
    message: 'endLine needs a line and must not come before it',
  })

export const UiAnchorSchema = z.object({
  route: z.string().optional(),
  selector: z.string().optional(),
  label: z.string().optional(),
})

export const StepSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'ids are lower case letters, digits and dashes'),
  title: z.string().min(1).max(120),
  say: z.string().max(2000).default(''),
  action: ActionSchema.optional(),
  highlight: TargetSchema.optional(),
  ui: UiAnchorSchema.optional(),
  code: z.array(CodeAnchorSchema).max(20).default([]),
  holdMs: z.number().int().min(0).max(60_000).optional(),
})

export const ViewportSchema = z.object({
  width: z.number().int().min(320).max(3840),
  height: z.number().int().min(240).max(2160),
})

/** How the page is shown: emulation and browser settings. Every field is optional. */
export const PageSettingsSchema = z.object({
  /** A Playwright device name ("iPhone 15", "Pixel 7", "iPad Mini"): its viewport, scale, user agent, touch. */
  device: z.string().min(1).max(80).optional(),
  deviceScaleFactor: z.number().min(1).max(3).optional(),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
  reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
  locale: z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'a BCP 47 locale like en-GB').optional(),
  timezoneId: z.string().regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/, 'an IANA time zone like Europe/Paris').optional(),
  isMobile: z.boolean().optional(),
  hasTouch: z.boolean().optional(),
  userAgent: z.string().min(1).max(400).optional(),
  /** Follow a tab or popup an action opens (default true). */
  followNewTabs: z.boolean().optional(),
  /** Ignore the page's Content Security Policy so the overlay is styled (default true; see the format doc). */
  bypassCSP: z.boolean().optional(),
})

/** How a walkthrough signs in. Values are names of things the person keeps, never the secrets themselves. */
export const AuthSchema = z.object({
  /** A signed-in state saved by `formrec login <url> --name NAME`. */
  state: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'state names are lower case letters, digits and dashes').optional(),
  /** Extra request headers; each value is a secret name. */
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), SecretRefSchema).optional(),
  /** HTTP basic auth: the user name in plain text, the password a secret. */
  basic: z.object({ username: z.string().min(1).max(200), password: SecretRefSchema }).optional(),
  /** Cookies set before the first page; each value is a secret. */
  cookies: z
    .array(z.object({ name: z.string().min(1).max(200), value: SecretRefSchema, url: z.string().url() }))
    .max(50)
    .optional(),
})

/** Timing, so a viewer can follow. Defaults in src/runner/pace.ts. */
export const PaceSchema = z.object({
  wordsPerMinute: z.number().int().min(60).max(400).optional(),
  minHoldMs: MS.optional(),
  /** Delay between typed characters (slow-motion typing). */
  typingDelayMs: z.number().int().min(0).max(1000).optional(),
  cursorMs: z.number().int().min(0).max(5000).optional(),
  settleMs: z.number().int().min(0).max(10_000).optional(),
})

export const CaptureSchema = z.object({
  /** "high": the page's own frames at full resolution, encoded by FFmpeg (needs FFmpeg); "standard": Playwright's video. */
  quality: z.enum(['standard', 'high']).optional(),
  fps: z.number().int().min(5).max(60).optional(),
})

/**
 * A variable a walkthrough declares: `{{name}}` in title, summary, goal, step titles and words, goto addresses, typed
 * values, select choices, waitFor text and addresses, dialog answers and target text is replaced by a value when
 * variants are recorded (src/variants/). The default is used when a value set gives none.
 */
export const VariableSchema = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'variable names are letters, digits and underscores'),
  default: z.string().max(500).optional(),
  description: z.string().max(200).optional(),
  /** A private variable's value is never kept in the variant's `variantOf` or shown in progress and results. */
  private: z.boolean().optional(),
})

export const WalkthroughSchema = z
  .object({
    formrec: z.literal(1),
    title: z.string().min(1).max(200),
    variables: z.array(VariableSchema).max(50).optional(),
    summary: z.string().max(4000).default(''),
    /** The plain-language goal the walkthrough was written for (what the person asked an agent to show). */
    goal: z.string().max(2000).optional(),
    baseUrl: z.string().url().optional(),
    viewport: ViewportSchema.default({ width: 1280, height: 800 }),
    page: PageSettingsSchema.optional(),
    auth: AuthSchema.optional(),
    pace: PaceSchema.optional(),
    capture: CaptureSchema.optional(),
    /**
     * Places on the page to cover in the recording whatever they show (all matches of each target, not only the first).
     * The runner also covers what looks secret by itself; see src/runner/redact.ts.
     */
    redact: z.array(TargetSchema).max(50).optional(),
    codebase: z
      .object({ root: z.string().min(1), repoUrl: z.string().url().optional() })
      .optional(),
    steps: z.array(StepSchema).min(1).max(200),
  })
  .superRefine((w, ctx) => {
    const names = new Set<string>()
    w.variables?.forEach((v, i) => {
      if (names.has(v.name)) ctx.addIssue({ code: 'custom', path: ['variables', i, 'name'], message: `duplicate variable ${v.name}` })
      names.add(v.name)
    })
    const seen = new Set<string>()
    w.steps.forEach((s, i) => {
      if (seen.has(s.id)) {
        ctx.addIssue({ code: 'custom', path: ['steps', i, 'id'], message: `duplicate step id ${s.id}` })
      }
      seen.add(s.id)
    })
  })

export type Target = z.infer<typeof TargetSchema>
export type Action = z.infer<typeof ActionSchema>
export type CodeAnchor = z.infer<typeof CodeAnchorSchema>
export type UiAnchor = z.infer<typeof UiAnchorSchema>
export type Step = z.infer<typeof StepSchema>
export type Walkthrough = z.infer<typeof WalkthroughSchema>
export type PageSettings = z.infer<typeof PageSettingsSchema>
export type Auth = z.infer<typeof AuthSchema>
export type Pace = z.infer<typeof PaceSchema>
export type Variable = z.infer<typeof VariableSchema>

/** Every secret name a walkthrough uses (fills, headers, basic auth, cookies). */
export function secretNames(walk: Walkthrough): string[] {
  const names = new Set<string>()
  for (const step of walk.steps) if (step.action?.kind === 'fill' && step.action.secret) names.add(step.action.secret)
  for (const ref of Object.values(walk.auth?.headers ?? {})) names.add(ref.secret)
  if (walk.auth?.basic) names.add(walk.auth.basic.password.secret)
  for (const c of walk.auth?.cookies ?? []) names.add(c.value.secret)
  return [...names]
}

export type ParseResult =
  | { ok: true; walkthrough: Walkthrough }
  | { ok: false; errors: string[] }

/** Parse untrusted input into a walkthrough, with readable errors. */
export function parseWalkthrough(input: unknown): ParseResult {
  const result = WalkthroughSchema.safeParse(input)
  if (result.success) return { ok: true, walkthrough: result.data }
  const errors = result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
  return { ok: false, errors }
}

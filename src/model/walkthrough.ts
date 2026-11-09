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
  })
  .refine((t) => Boolean(t.selector || t.text || t.role), {
    message: 'a target needs a selector, a text or a role',
  })

export const ActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('goto'), url: z.string().describe('relative to baseUrl; empty opens baseUrl itself') }),
  z.object({ kind: z.literal('click'), target: TargetSchema }),
  z.object({ kind: z.literal('hover'), target: TargetSchema }),
  z.object({ kind: z.literal('fill'), target: TargetSchema, value: z.string() }),
  z.object({ kind: z.literal('press'), key: z.string().min(1), target: TargetSchema.optional() }),
  z.object({ kind: z.literal('scroll'), target: TargetSchema }),
  z.object({ kind: z.literal('wait'), ms: z.number().int().min(0).max(60_000) }),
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

export const WalkthroughSchema = z
  .object({
    formrec: z.literal(1),
    title: z.string().min(1).max(200),
    summary: z.string().max(4000).default(''),
    baseUrl: z.string().url().optional(),
    viewport: ViewportSchema.default({ width: 1280, height: 800 }),
    codebase: z
      .object({ root: z.string().min(1), repoUrl: z.string().url().optional() })
      .optional(),
    steps: z.array(StepSchema).min(1).max(200),
  })
  .superRefine((w, ctx) => {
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

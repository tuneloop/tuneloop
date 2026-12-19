/**
 * Request-body validation, in one shape so every route refuses the same way.
 *
 * zod rather than hand-written `typeof` ladders because C1's editing surface
 * is deeply nested -- providers holding models holding capability booleans --
 * and a 400 there has to say *which field*, not that the body was wrong. The
 * auth routes are simple enough not to need it, and use it anyway: a second
 * validation style would be the one that gets it wrong.
 */
import type { FastifyReply } from 'fastify'
import type { z } from 'zod'

export interface FieldProblem {
  path: string
  message: string
}

/**
 * A field's own message when it is left out, and zod's when it is the wrong
 * type: what zod 3 called `required_error`. Pass it as a schema's `error`.
 */
export const whenMissing =
  (message: string) =>
  (issue: { input?: unknown }): string | undefined =>
    issue.input === undefined ? message : undefined

/**
 * Parse, or send a 400 naming the fields and return undefined. The caller's
 * shape is `const body = parseOr400(...); if (!body) return`, which TypeScript
 * narrows correctly.
 */
export function parseOr400<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
  reply: FastifyReply,
): z.infer<T> | undefined {
  const result = schema.safeParse(value ?? {})
  if (result.success) return result.data
  const fields: FieldProblem[] = result.error.issues.map((i) => ({
    path: i.path.join('.'),
    message: i.message,
  }))
  // `error` carries the first problem so a caller that only renders one string
  // still says something true and specific; `fields` is what a form binds to.
  reply.code(400).send({ error: fields[0]?.message ?? 'invalid request', fields })
  return undefined
}

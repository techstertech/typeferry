import { z } from 'zod'

const DEFAULT_DEV_TOKEN = 'change-me-development-token'

const portSchema = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(65_535))

const originSchema = z
  .url()
  .refine(
    value => {
      const protocol = new URL(value).protocol
      return protocol === 'http:' || protocol === 'https:'
    },
    { message: 'CLIENT_ORIGIN must use http: or https:' },
  )
  .transform(value => new URL(value).origin)

const environmentSchema = z
  .object({
    CLIENT_ORIGIN: originSchema,
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    PORT: portSchema.default(8002),
    SAMPLE_AUTH_TOKEN: z.string().min(16),
  })
  .superRefine((value, ctx) => {
    if (
      value.NODE_ENV === 'production' &&
      value.SAMPLE_AUTH_TOKEN === DEFAULT_DEV_TOKEN
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['SAMPLE_AUTH_TOKEN'],
        message:
          'SAMPLE_AUTH_TOKEN must not use the default development token in production',
      })
    }
  })

export type Environment = z.infer<typeof environmentSchema>

/**
 * Parses an environment-like record into the server's strict configuration.
 *
 * Falls back to `RENDER_EXTERNAL_URL` when `CLIENT_ORIGIN` is unset so
 * single-service Render deployments admit their public origin automatically.
 */
export function parseEnvironment(input: NodeJS.ProcessEnv): Environment {
  const clientOrigin =
    input['CLIENT_ORIGIN']?.trim() || input['RENDER_EXTERNAL_URL']?.trim()

  return environmentSchema.parse({
    ...input,
    CLIENT_ORIGIN: clientOrigin,
  })
}

/**
 * Validated server configuration. Invalid process state fails during startup.
 */
export const env = parseEnvironment(process.env)

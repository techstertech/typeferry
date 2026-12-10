import type { Context, ErrorHandler, MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { ZodError } from 'zod'

import { Errors, PublicError, SchemaValidationError } from '../utils'
import type { Server } from './server'

/** Typed Hono middleware pair backed by a TypeFerry server transport. */
export interface ServerHttpMiddleware {
  readonly auth: MiddlewareHandler
  readonly context: MiddlewareHandler
}

/**
 * Returns lazy Hono middleware delegates resolved from `getServer()` per
 * request so routers can be constructed before the server instance exists.
 */
export function createServerHttpMiddleware(
  getServer: () => Server,
): ServerHttpMiddleware {
  return {
    auth: (c, next) => getServer().httpMiddleware.auth(c, next),
    context: (c, next) => getServer().httpMiddleware.context(c, next),
  }
}

/** Customization hooks accepted by {@link createErrorHandler}. */
export interface CreateErrorHandlerOptions {
  /** Maps domain errors before default PublicError / ZodError handling runs. */
  readonly mapError?: (error: unknown, c: Context) => Response | undefined
  /** Invoked when an unexpected non-domain error produces HTTP 500. */
  readonly onError?: (error: unknown, c: Context) => void
}

/**
 * Maps Hono `HTTPException`, TypeFerry `PublicError`, `SchemaValidationError`,
 * and `ZodError` to structured HTTP responses with a safe 500 fallback.
 */
export function createErrorHandler(
  options?: CreateErrorHandlerOptions,
): ErrorHandler {
  return (error, c) => {
    const custom = options?.mapError?.(error, c)
    if (custom) return custom

    if (error instanceof HTTPException) {
      return error.getResponse()
    }

    if (error instanceof PublicError) {
      return c.json({ error: error.message }, 400)
    }

    if (error instanceof SchemaValidationError) {
      return c.json({ error: error.message, errors: error.errors }, 400)
    }

    if (error instanceof ZodError) {
      return c.json({ error: 'Validation failed', issues: error.issues }, 400)
    }

    options?.onError?.(error, c)
    return c.json({ error: Errors.INTERNAL_ERROR }, 500)
  }
}

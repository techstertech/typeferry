import { Hono, type MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { Errors, PublicError, SchemaValidationError } from '../utils'
import {
  createErrorHandler,
  createServerHttpMiddleware,
} from './http-middleware'
import type { Server } from './server'

describe('http-middleware', () => {
  it('delegates auth and context lazily through createServerHttpMiddleware', async () => {
    const authSpy: MiddlewareHandler = async (c, next) => {
      if (c.req.header('x-auth') !== 'valid') {
        return c.text('403 Forbidden', 403)
      }
      c.set('context' as never, { user: { _id: 'u1' } } as never)
      await next()
    }
    const contextSpy: MiddlewareHandler = async (c, next) => {
      c.set('context' as never, { optional: true } as never)
      await next()
    }

    const fakeServer = {
      httpMiddleware: { auth: authSpy, context: contextSpy },
    } as unknown as Server

    const middleware = createServerHttpMiddleware(() => fakeServer)
    const app = new Hono()

    app.get('/protected', middleware.auth, (c) =>
      c.json(c.get('context' as never)),
    )
    app.get('/public', middleware.context, (c) =>
      c.json(c.get('context' as never)),
    )

    const denied = await app.request('/protected')
    expect(denied.status).toBe(403)

    const authorized = await app.request('/protected', {
      headers: { 'x-auth': 'valid' },
    })
    expect(authorized.status).toBe(200)
    await expect(authorized.json()).resolves.toEqual({ user: { _id: 'u1' } })

    const open = await app.request('/public')
    expect(open.status).toBe(200)
    await expect(open.json()).resolves.toEqual({ optional: true })
  })

  it('maps domain, validation, HTTPException, and unexpected errors in createErrorHandler', async () => {
    const onError = vi.fn()
    const app = new Hono()

    class DomainError extends Error {
      constructor(
        readonly status: 404 | 409,
        message: string,
      ) {
        super(message)
      }
    }

    app.onError(
      createErrorHandler({
        mapError: (error, c) =>
          error instanceof DomainError
            ? c.json({ error: error.message }, error.status)
            : undefined,
        onError,
      }),
    )

    app.get('/domain', () => {
      throw new DomainError(409, 'Conflict')
    })
    app.get('/public-err', () => {
      throw new PublicError('Invalid operation')
    })
    app.get('/schema-err', () => {
      throw new SchemaValidationError('Invalid schema', ['bad field'])
    })
    app.get('/zod-err', () => {
      z.object({ count: z.number() }).parse({ count: 'nope' })
      return new Response('unreachable')
    })
    app.get('/http-exc', () => {
      throw new HTTPException(418, { message: 'Teapot' })
    })
    app.get('/unexpected', () => {
      throw new Error('Database offline')
    })

    const domainRes = await app.request('/domain')
    expect(domainRes.status).toBe(409)
    await expect(domainRes.json()).resolves.toEqual({ error: 'Conflict' })

    const publicRes = await app.request('/public-err')
    expect(publicRes.status).toBe(400)
    await expect(publicRes.json()).resolves.toEqual({
      error: 'Invalid operation',
    })

    const schemaRes = await app.request('/schema-err')
    expect(schemaRes.status).toBe(400)
    await expect(schemaRes.json()).resolves.toEqual({
      error: 'Invalid schema',
      errors: ['bad field'],
    })

    const zodRes = await app.request('/zod-err')
    expect(zodRes.status).toBe(400)
    const zodBody = (await zodRes.json()) as {
      error: string
      issues: unknown[]
    }
    expect(zodBody.error).toBe('Validation failed')
    expect(zodBody.issues.length).toBeGreaterThan(0)

    const httpRes = await app.request('/http-exc')
    expect(httpRes.status).toBe(418)

    const unknownRes = await app.request('/unexpected')
    expect(unknownRes.status).toBe(500)
    await expect(unknownRes.json()).resolves.toEqual({
      error: Errors.INTERNAL_ERROR,
    })
    expect(onError).toHaveBeenCalledTimes(1)
  })
})

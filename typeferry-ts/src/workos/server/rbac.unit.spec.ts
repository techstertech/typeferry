import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { ClientNode } from '../../server/client-node'
import {
  Method as MethodDecorator,
  Namespace,
  Public,
  Schema,
  Use,
  registerNamespace,
} from '../../server/decorators'
import { Server } from '../../server/server'
import { Errors, PublicError } from '../../utils'
import { WORKOS_AUTH_PROVIDER } from '../shared/types'
import {
  RequireOrg,
  RequirePermission,
  RequireRole,
  getCurrentWorkOSContext,
  getWorkOSContext,
  requireOrg,
  requirePermission,
  requireRole,
} from './rbac'
import type { WorkOSAuthContext } from './types'

function buildWorkOSContext(
  overrides: Partial<WorkOSAuthContext> = {},
): WorkOSAuthContext {
  const defaultWorkosUser = {
    _id: 'user_1',
    id: 'user_1',
    email: 'pm@acme.example',
    emailVerified: true,
    firstName: 'Pat',
    lastName: 'Manager',
    profilePictureUrl: null,
  }

  return {
    provider: WORKOS_AUTH_PROVIDER,
    user: defaultWorkosUser,
    workosUser: defaultWorkosUser,
    workosUserId: defaultWorkosUser.id,
    sessionId: 'sess_1',
    organizationId: 'org_acme',
    role: 'property_manager',
    roles: ['property_manager'],
    permissions: ['leases:read', 'leases:write'],
    ...overrides,
  }
}

function createNode(
  server: Server,
  context: WorkOSAuthContext | null,
  options: { readonly isServer?: boolean } = {},
): ClientNode {
  const node = new ClientNode(server)
  if (options.isServer) {
    node.isServer = true
    return node
  }
  if (context) {
    node.authenticated = true
    node.setContext(context)
  }
  return node
}

describe('WorkOS RBAC decorators, middleware, and context helpers', () => {
  let server: Server | undefined

  afterEach(async () => {
    if (server) {
      await server.close()
      server = undefined
    }
  })

  it('rejects empty role or permission lists at registration time', () => {
    expect(() => requireRole([])).toThrow()
    expect(() => requireRole('')).toThrow()
    expect(() => requirePermission([])).toThrow()
    expect(() => requirePermission('')).toThrow()
    expect(() => RequireRole([])).toThrow()
    expect(() => RequirePermission([])).toThrow()
  })

  it('enforces org, role (any/all), permission (all/any), and exposes AsyncLocalStorage context', async () => {
    server = new Server({ port: 0, globalInstance: true })
    await server.isReady()

    const trace: string[] = []

    const propertyScopeMiddleware = function (
      this: ClientNode,
      params: { readonly propertyId: string },
    ) {
      trace.push(`property:${params.propertyId}`)
      const ambient = getCurrentWorkOSContext()
      if (!ambient || ambient.organizationId !== 'org_acme') {
        throw new PublicError(Errors.METHOD_FORBIDDEN)
      }
      return { ...params, scoped: true }
    }

    @Namespace('leases')
    class LeaseMethods {
      @MethodDecorator()
      @RequireOrg()
      @Schema(z.object({ propertyId: z.string().min(1) }))
      @RequirePermission(['leases:read', 'leases:write'])
      @Use(propertyScopeMiddleware)
      update(
        client: ClientNode,
        params: { readonly propertyId: string; readonly scoped?: boolean },
      ) {
        trace.push('handler')
        const ctx = getWorkOSContext(client)
        const ambient = getCurrentWorkOSContext()
        return {
          orgId: ctx?.organizationId,
          ambientUserId: ambient?.user.id,
          scoped: params.scoped,
        }
      }

      @MethodDecorator()
      @RequireRole(['admin', 'property_manager'], { match: 'any' })
      anyRole(client: ClientNode) {
        return getWorkOSContext(client)?.role
      }

      @MethodDecorator()
      @RequireRole(['admin', 'property_manager'], { match: 'all' })
      allRoles(client: ClientNode) {
        return getWorkOSContext(client)?.roles
      }

      @MethodDecorator()
      @RequirePermission(['billing:write', 'leases:write'], { match: 'any' })
      anyPermission() {
        return 'ok'
      }

      @MethodDecorator()
      @Public()
      @RequirePermission('leases:write')
      accidentalPublicWithPermission() {
        return 'should-never-run-anonymously'
      }

      @MethodDecorator()
      @RequirePermission('leases:write', { allowServerCalls: true })
      serverAllowed() {
        return 'server-ok'
      }
    }

    registerNamespace(LeaseMethods)

    const updateMethod = server.getMethod('leases.update')
    expect(updateMethod?.isProtected).toBe(true)

    const allowedNode = createNode(server, buildWorkOSContext())
    const result = await updateMethod!.exec({ propertyId: 'prop_1' }, allowedNode)

    expect(result).toEqual({
      orgId: 'org_acme',
      ambientUserId: 'user_1',
      scoped: true,
    })
    expect(trace).toEqual(['property:prop_1', 'handler'])

    // Outside RPC execution, ambient context returns null.
    expect(getCurrentWorkOSContext()).toBeNull()

    // Missing org fails closed.
    const noOrgNode = createNode(
      server,
      buildWorkOSContext({ organizationId: null }),
    )
    await expect(
      updateMethod!.exec({ propertyId: 'prop_1' }, noOrgNode),
    ).rejects.toThrow(Errors.METHOD_FORBIDDEN)

    // Missing one of required permissions (`match: 'all'` default) fails closed.
    const readOnlyNode = createNode(
      server,
      buildWorkOSContext({ permissions: ['leases:read'] }),
    )
    await expect(
      updateMethod!.exec({ propertyId: 'prop_1' }, readOnlyNode),
    ).rejects.toThrow(Errors.METHOD_FORBIDDEN)

    // Role matching: any succeeds, all fails when missing 'admin'.
    const anyRoleMethod = server.getMethod('leases.anyRole')!
    const allRolesMethod = server.getMethod('leases.allRoles')!
    expect(await anyRoleMethod.exec({}, allowedNode)).toBe('property_manager')
    await expect(allRolesMethod.exec({}, allowedNode)).rejects.toThrow(
      Errors.METHOD_FORBIDDEN,
    )

    // Permission `match: 'any'` succeeds when one matches.
    const anyPermMethod = server.getMethod('leases.anyPermission')!
    expect(await anyPermMethod.exec({}, allowedNode)).toBe('ok')

    // Even if `@Public()` was paired with `@RequirePermission`, anonymous fails closed at runtime.
    const anonNode = createNode(server, null)
    const publicConflict = server.getMethod('leases.accidentalPublicWithPermission')!
    await expect(publicConflict.exec({}, anonNode)).rejects.toThrow(
      Errors.METHOD_FORBIDDEN,
    )

    // `server.call(...)` (`node.isServer === true`) fails closed by default.
    await expect(
      server.call('leases.update', { propertyId: 'prop_1' }),
    ).rejects.toThrow(Errors.METHOD_FORBIDDEN)

    // Explicit `allowServerCalls: true` permits `server.call(...)`.
    expect(await server.call('leases.serverAllowed', {})).toBe('server-ok')
  })

  it('supports standalone middleware composition via requireOrg/requireRole/requirePermission', async () => {
    server = new Server({ port: 0 })
    await server.isReady()

    server.addMethod(
      'direct.guard',
      function (params: { readonly value: number }) {
        return params.value * 2
      },
      {
        protected: true,
        middleware: [
          requireOrg(),
          requireRole('admin'),
          requirePermission('ledger:export'),
        ],
      },
    )

    const method = server.getMethod('direct.guard')!
    const adminNode = createNode(
      server,
      buildWorkOSContext({
        role: 'admin',
        roles: ['admin'],
        permissions: ['ledger:export'],
      }),
    )
    const nonAdminNode = createNode(server, buildWorkOSContext())

    expect(await method.exec({ value: 21 }, adminNode)).toBe(42)
    await expect(method.exec({ value: 21 }, nonAdminNode)).rejects.toThrow(
      Errors.METHOD_FORBIDDEN,
    )
  })
})

import { afterEach, describe, expect, it } from 'vitest'

import { ClientNode } from '../../server/client-node'
import { Server } from '../../server/server'
import { NO_CHANNEL } from '../../utils'
import { WORKOS_AUTH_PROVIDER } from '../shared/types'
import {
  createOrgChannelAuthorizer,
  requireEventOrg,
  requireEventPermission,
  requireEventRole,
} from './channels'
import type { WorkOSAuthContext } from './types'

function buildContext(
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
    permissions: ['audit:read', 'leases:write'],
    ...overrides,
  }
}

function createNode(
  server: Server,
  context: WorkOSAuthContext | null,
): ClientNode {
  const node = new ClientNode(server)
  if (context) {
    node.authenticated = true
    node.setContext(context)
  }
  return node
}

describe('WorkOS channel and event authorization helpers', () => {
  let server: Server | undefined

  afterEach(async () => {
    if (server) {
      await server.close()
      server = undefined
    }
  })

  it('enforces organization channel isolation, user channels, and fail-closed live checks', async () => {
    server = new Server({ port: 0 })
    await server.isReady()

    let liveAllowed = true
    let shouldThrow = false

    const authorizer = createOrgChannelAuthorizer({
      authorizeAdditionalChannel: (_client, channel) => channel === 'public:status',
      validateLiveAccess: () => {
        if (shouldThrow) throw new Error('redis down')
        return liveAllowed
      },
    })

    const authed = createNode(server, buildContext())
    const noOrg = createNode(server, buildContext({ organizationId: null }))
    const anon = createNode(server, null)

    expect(await authorizer(authed, 'org:org_acme')).toBe(true)
    expect(await authorizer(authed, 'org:org_other')).toBe(false)
    expect(await authorizer(authed, 'user_1')).toBe(true)
    expect(await authorizer(authed, 'user_2')).toBe(false)
    expect(await authorizer(authed, NO_CHANNEL)).toBe(false)
    expect(await authorizer(authed, 'public:status')).toBe(true)
    expect(await authorizer(noOrg, 'org:org_acme')).toBe(false)
    expect(await authorizer(anon, 'org:org_acme')).toBe(false)

    // Live access revocation denies immediately.
    liveAllowed = false
    expect(await authorizer(authed, 'org:org_acme')).toBe(false)

    // Thrown error fails closed.
    liveAllowed = true
    shouldThrow = true
    expect(await authorizer(authed, 'org:org_acme')).toBe(false)
  })

  it('enforces event org, role, and permission predicates with fail-closed errors', async () => {
    server = new Server({ port: 0 })
    await server.isReady()

    const authed = createNode(server, buildContext())
    const anon = createNode(server, null)

    const orgPred = requireEventOrg({ channelPrefix: 'org:' })
    expect(await orgPred(authed, 'lease:updated', 'org:org_acme')).toBe(true)
    expect(await orgPred(authed, 'lease:updated', 'org:org_other')).toBe(false)
    expect(await orgPred(anon, 'lease:updated', 'org:org_acme')).toBe(false)

    const rolePred = requireEventRole(['admin', 'property_manager'])
    expect(await rolePred(authed, 'lease:updated', 'org:org_acme')).toBe(true)

    const adminOnlyPred = requireEventRole('admin')
    expect(await adminOnlyPred(authed, 'lease:updated', 'org:org_acme')).toBe(
      false,
    )

    const permPred = requireEventPermission(['audit:read', 'leases:write'])
    expect(await permPred(authed, 'audit:created', 'org:org_acme')).toBe(true)

    const throwingPermPred = requireEventPermission('audit:read', {
      validateLiveAccess: () => {
        throw new Error('store unavailable')
      },
    })
    expect(await throwingPermPred(authed, 'audit:created', 'org:org_acme')).toBe(
      false,
    )
  })
})

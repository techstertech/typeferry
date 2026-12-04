// @vitest-environment jsdom

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  SqliteLiveStatus,
  sqliteLivePublication,
  type SqliteLiveRow,
  type SqliteLiveViewSnapshot,
} from '../index'
import { useSqliteLivePublication } from './use-sqlite-live-publication'

interface ProjectRow extends SqliteLiveRow {
  readonly id: string
  readonly name: string
}

const projectsDescriptor = sqliteLivePublication<
  { readonly teamId: string; readonly archived: boolean },
  ProjectRow
>()('projects.by-team')

interface MockView {
  readonly start: ReturnType<typeof vi.fn>
  readonly stop: ReturnType<typeof vi.fn>
  readonly resync: ReturnType<typeof vi.fn>
  readonly notify: () => void
  snapshot: SqliteLiveViewSnapshot<ProjectRow>
}

const createdViews: MockView[] = []
let activeClient: { readonly uuid: string } | null = { uuid: 'client-react-1' }

vi.mock('../../react', () => ({
  useClient: () => activeClient,
}))

vi.mock('../client', () => ({
  createSqliteLiveView: () => {
    const listeners = new Set<() => void>()
    const mockView: MockView = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      resync: vi.fn(async () => undefined),
      snapshot: {
        status: SqliteLiveStatus.CONNECTING,
        rows: [],
        error: null,
      },
      notify: () => {
        for (const listener of listeners) {
          listener()
        }
      },
    }

    createdViews.push(mockView)

    return {
      start: mockView.start,
      stop: mockView.stop,
      resync: mockView.resync,
      getSnapshot: () => mockView.snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
  },
}))

describe('useSqliteLivePublication', () => {
  beforeEach(() => {
    createdViews.length = 0
    activeClient = { uuid: 'client-react-1' }
  })

  it('contains zero node:* or server imports in React adapter files', async () => {
    for (const fileName of ['use-sqlite-live-publication.tsx', 'index.ts']) {
      const content = await readFile(
        path.join(import.meta.dirname, fileName),
        'utf8',
      )

      expect(content).not.toMatch(/from\s+['"]node:/u)
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)+server/u)
      expect(content).not.toMatch(/\/sqlite\/server/u)
    }
  })

  it('throws when mounted outside a TypeFerry client provider', () => {
    activeClient = null

    expect(() =>
      renderHook(() =>
        useSqliteLivePublication({
          publication: projectsDescriptor,
          args: { teamId: 'team-1', archived: false },
        }),
      ),
    ).toThrow('Client Not Found')
  })

  it('preserves subscription across canonical-equal args and re-subscribes when args change', async () => {
    const { result, rerender, unmount } = renderHook(
      (props: { readonly args: { readonly teamId: string; readonly archived: boolean } }) =>
        useSqliteLivePublication({
          publication: projectsDescriptor,
          args: props.args,
        }),
      {
        initialProps: {
          args: { teamId: 'team-1', archived: false },
        },
      },
    )

    expect(createdViews).toHaveLength(1)
    const firstView = createdViews[0]!
    expect(firstView.start).toHaveBeenCalledOnce()
    expect(result.current.status).toBe('connecting')

    // Rerendering with reversed object key order must retain the same live view.
    rerender({
      args: { archived: false, teamId: 'team-1' },
    })

    expect(createdViews).toHaveLength(1)
    expect(firstView.stop).not.toHaveBeenCalled()

    act(() => {
      firstView.snapshot = {
        status: SqliteLiveStatus.READY,
        rows: [{ id: 'proj-1', name: 'Local App' }],
        error: null,
      }
      firstView.notify()
    })

    expect(result.current.status).toBe('ready')
    expect(result.current.rows).toEqual([{ id: 'proj-1', name: 'Local App' }])

    await result.current.resync()
    expect(firstView.resync).toHaveBeenCalledOnce()

    // Changing args must stop the previous view and start a new one.
    rerender({
      args: { teamId: 'team-2', archived: true },
    })

    expect(firstView.stop).toHaveBeenCalledOnce()
    expect(createdViews).toHaveLength(2)
    expect(createdViews[1]!.start).toHaveBeenCalledOnce()

    unmount()
    expect(createdViews[1]!.stop).toHaveBeenCalledOnce()
  })
})

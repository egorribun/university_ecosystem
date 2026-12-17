import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { useScheduleData } from "@/hooks/useScheduleData"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

/**
 * The hook runs with the real useAuth: identity changes arrive through the
 * auth store as sync-lane updates, right after a passive effect of the mount.
 */

vi.mock("@/db/lazy", () => ({
  getDatabase: vi.fn(),
  getDatabaseLazily: vi.fn(),
}))

import api from "@/api/client"
import { getDatabaseLazily } from "@/db/lazy"

const getDatabaseMock = vi.mocked(getDatabaseLazily)

const groups = [
  { id: "group-a", name: "A" },
  { id: "group-b", name: "B" },
]
const studentA = { id: "owner-a", role: "student", group_id: "group-a" } as UserState
const studentB = { id: "owner-b", role: "student", group_id: "group-b" } as UserState

function newClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  })
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function seededClient(): QueryClient {
  const client = newClient()
  client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
  client.setQueryData(pageScheduleQueryOptions("group-a").queryKey, [])
  client.setQueryData(pageScheduleQueryOptions("group-b").queryKey, [])
  return client
}

describe("useScheduleData identity changes with the real auth store", () => {
  beforeEach(() => {
    getDatabaseMock.mockReset()
    vi.spyOn(api, "get").mockImplementation(() => new Promise(() => {}))
    getDatabaseMock.mockResolvedValue({
      schedule: { bulkUpsert: vi.fn().mockResolvedValue(undefined) },
    } as never)
    useAuthStore.setState({ user: studentA, loading: false })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useAuthStore.setState({ user: null, loading: true })
  })

  it("selects the new account's group when the account changes right after mount", () => {
    const client = seededClient()
    const view = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    try {
      expect(view.result.current.selectedGroup).toBe("group-a")
      act(() => useAuthStore.setState({ user: studentB, loading: false }))
      expect(view.result.current.selectedGroup).toBe("group-b")
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("clears the previous account's group when the user signs out right after mount", () => {
    const client = seededClient()
    const view = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    try {
      expect(view.result.current.selectedGroup).toBe("group-a")
      act(() => useAuthStore.setState({ user: null, loading: false }))
      expect(view.result.current.selectedGroup).toBeNull()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("keeps a group chosen by a teacher when the group list is refreshed", async () => {
    const client = seededClient()
    useAuthStore.setState({ user: { id: "owner-t", role: "teacher" } as UserState })
    const view = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    try {
      expect(view.result.current.selectedGroup).toBe("group-a")
      act(() => view.result.current.setSelectedGroup("group-b"))
      act(() => {
        client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
          { id: "group-a", name: "A renamed" },
          { id: "group-b", name: "B renamed" },
        ])
      })
      await waitFor(() => expect(view.result.current.groups[1]?.name).toBe("B renamed"))
      expect(view.result.current.selectedGroup).toBe("group-b")
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("keeps the current group when the student's own group changes", () => {
    const client = seededClient()
    const view = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    try {
      expect(view.result.current.selectedGroup).toBe("group-a")
      act(() => useAuthStore.setState({ user: { ...studentA, group_id: "group-b" } as UserState }))
      expect(view.result.current.user?.group_id).toBe("group-b")
      expect(view.result.current.selectedGroup).toBe("group-a")
    } finally {
      view.unmount()
      client.clear()
    }
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query"
import { useLayoutEffect, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nextProvider } from "react-i18next"

import { useScheduleData } from "@/hooks/useScheduleData"
import { createQueryClient, getQueryCacheIdentity } from "@/app/queryClient"
import { CampusTimezoneProvider, useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { createI18nInstance } from "@/i18n/config"
import {
  anonymousScheduleGroupsQueryKey,
  scheduleGroupsQueryOptions,
  pageScheduleQueryOptions,
} from "@/api/hooks/schedule"
import { OWN_LESSONS_QUERY_KEY } from "@/api/hooks/teacherSchedule"
import { currentUserQueryOptions } from "@/api/hooks/users"
import {
  scheduleQueryKey,
  type ScheduleGroup,
  type Lesson,
} from "@/components/schedule/scheduleUtils"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import {
  createOptimisticLessonUpdater,
  createRollbackUpdater,
} from "@/components/schedule/dialogs/EditLessonDialog"

/**
 * Closes (vitest count delta from
 * useScheduleData refactor = 0).
 *
 * Asserts the SSR-loader integration path end-to-end:
 *  1. When the QueryClient cache is pre-populated with groups (as the
 *     /schedule SSR loader does via ensureQueryData(scheduleGroupsQueryOptions())),
 *     the hook reads from cache without re-fetching.
 *  2. Auto-select picks user.group_id from the prefetched cache.
 *  3. The schedule query fires with the resolved groupId.
 *  4. Cache identity preservation: queryKey shapes match the factory
 *     output exactly so SSR-prefetched entries hydrate cleanly into
 *     client-side useScheduleData consumption.
 */

vi.mock("@/api/client", () => ({
  default: {
    get: vi.fn(),
  },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: vi.fn(),
}))

import api from "@/api/client"
import { useAuth } from "@/contexts/AuthContext"

const apiGetMock = vi.mocked(api.get)
const useAuthMock = vi.mocked(useAuth)

function setAuthFixture(user: UserState | null) {
  useAuthMock.mockReturnValue({ user } as never)
  useAuthStore.setState({ user, loading: false })
}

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

function campusWrapper(client: QueryClient, timeZone: string) {
  return function CampusWrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <CampusTimezoneProvider timeZone={timeZone}>{children}</CampusTimezoneProvider>
      </QueryClientProvider>
    )
  }
}
function campusBoundaryClient(groupId: string): QueryClient {
  const client = newClient()
  const lessons: Lesson[] = [
    {
      id: "odd-early",
      group_id: groupId,
      weekday: "monday",
      start_time: "00:15",
      end_time: "00:45",
      subject: "Early campus lesson",
      teacher: "Teacher",
      room: "101",
      lesson_type: "lecture",
      parity: "odd",
    },
    {
      id: "even-only",
      group_id: groupId,
      weekday: "monday",
      start_time: "00:20",
      end_time: "00:40",
      subject: "Other parity",
      teacher: "Teacher",
      room: "102",
      lesson_type: "lecture",
      parity: "even",
    },
    {
      id: "odd-late",
      group_id: groupId,
      weekday: "monday",
      start_time: "01:00",
      end_time: "02:00",
      subject: "Later campus lesson",
      teacher: "Teacher",
      room: "103",
      lesson_type: "lecture",
      parity: "odd",
    },
  ]
  client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: groupId, name: "Campus" }])
  client.setQueryData(pageScheduleQueryOptions(groupId, false, "en").queryKey, lessons)
  setAuthFixture({
    id: "campus-fixture-user",
    role: "student",
    group_id: groupId,
  } as UserState)
  return client
}

describe("useScheduleData (factory integration)", () => {
  beforeEach(() => {
    apiGetMock.mockReset()
    useAuthMock.mockReset()
    setAuthFixture({ id: "schedule-cache-test-user" } as UserState)
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
  })

  it("does not let a retired account update or refresh its old group", async () => {
    const first = { id: "owner-a", role: "student", group_id: "group-a" } as UserState
    const second = { id: "owner-b", role: "student", group_id: "group-b" } as UserState
    const client = createQueryClient()
    setAuthFixture(first)
    const oldKey = pageScheduleQueryOptions("group-a", false, "en").queryKey
    const oldLesson = {
      id: "old-lesson",
      group_id: "group-a",
      weekday: "monday",
      start_time: "09:00",
      end_time: "10:00",
      subject: "Old account lesson",
      parity: "both",
    } as Lesson
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(oldKey, [oldLesson])
    apiGetMock.mockImplementation(() => new Promise(() => {}))
    const view = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    try {
      await waitFor(() => expect(view.result.current.rawSchedule).toEqual([oldLesson]))
      const oldUpdate = view.result.current.applyScheduleUpdate
      const oldRefresh = view.result.current.refresh
      let oldReceipt: ReturnType<typeof oldUpdate>
      act(() => {
        oldReceipt = oldUpdate((rows) => rows)
      })
      expect(oldReceipt).toBeDefined()
      const invalidate = vi.spyOn(client, "invalidateQueries")
      act(() => {
        setAuthFixture(second)
        expect(getQueryCacheIdentity()).toBe("owner-b")
        expect(oldUpdate(() => [oldLesson])).toBeUndefined()
        oldRefresh()
      })
      await act(async () => {
        await oldReceipt?.invalidate()
      })
      expect(client.getQueryData(oldKey)).toBeUndefined()
      expect(invalidate).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("resets the selected group when the confirmed account changes", async () => {
    const first = { id: "owner-a", role: "student", group_id: "group-a" } as UserState
    const second = { id: "owner-b", role: "student", group_id: "group-b" } as UserState
    const groups = [
      { id: "group-a", name: "A" },
      { id: "group-b", name: "B" },
    ]
    const firstLesson = {
      id: "lesson-a",
      group_id: "group-a",
      weekday: "monday",
      start_time: "09:00",
      end_time: "10:00",
      subject: "First group",
      parity: "both",
    } as Lesson
    const secondLesson = {
      ...firstLesson,
      id: "lesson-b",
      group_id: "group-b",
      subject: "Second group",
    }
    const client = createQueryClient()
    setAuthFixture(first)
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [firstLesson])
    apiGetMock.mockImplementation(async (url) => {
      if (url === "/groups") return { data: groups } as never
      if (url === "/schedule/group-b") return { data: [secondLesson] } as never
      throw new Error("unexpected schedule query")
    })
    const view = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    try {
      await waitFor(() => expect(view.result.current.rawSchedule).toEqual([firstLesson]))
      act(() => {
        setAuthFixture(second)
        // The mocked useAuth does not subscribe to store changes like the real hook.
        view.rerender()
      })
      await waitFor(() => expect(view.result.current.selectedGroup).toBe("group-b"))
      await waitFor(() => expect(view.result.current.rawSchedule).toEqual([secondLesson]))
      expect(apiGetMock).not.toHaveBeenCalledWith("/schedule/group-a", expect.anything())
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("drops a selected group removed by a successful groups refresh", async () => {
    const teacher = { id: "owner-a", role: "teacher" } as UserState
    const client = createQueryClient()
    setAuthFixture(teacher)
    const oldKey = pageScheduleQueryOptions("group-a", false, "en").queryKey
    const oldLesson = {
      id: "old-lesson",
      group_id: "group-a",
      weekday: "monday",
      start_time: "09:00",
      end_time: "10:00",
      subject: "Old group lesson",
      parity: "both",
    } as Lesson
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
      { id: "group-a", name: "A" },
      { id: "group-b", name: "B" },
    ])
    client.setQueryData(oldKey, [oldLesson])
    apiGetMock.mockImplementation(() => new Promise(() => {}))
    const view = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    try {
      await waitFor(() => expect(view.result.current.selectedGroup).toBe("group-a"))
      expect(view.result.current.rawSchedule).toEqual([oldLesson])
      const oldUpdate = view.result.current.applyScheduleUpdate
      act(() =>
        client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-b", name: "B" }])
      )
      await waitFor(() => expect(view.result.current.selectedGroup).toBe("group-b"))
      expect(view.result.current.rawSchedule).toEqual([])
      expect(oldUpdate(() => [oldLesson])).toBeUndefined()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("keeps the schedule loading until the automatically selected group's uncached data arrives", async () => {
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-1", name: "Group 1" }])
    setAuthFixture({ id: "u1", role: "student", group_id: "group-1" } as UserState)
    let resolveSchedule = () => {}
    const response = new Promise<{ data: never[] }>((resolve) => {
      resolveSchedule = () => resolve({ data: [] })
    })
    apiGetMock.mockReturnValue(response as never)

    const observations: { group: string | null; loading: boolean }[] = []
    const { result } = renderHook(
      () => {
        const value = useScheduleData()
        useLayoutEffect(() => {
          observations.push({ group: value.selectedGroup, loading: value.isLoading })
        }, [value.selectedGroup, value.isLoading])
        return value
      },
      { wrapper: wrapper(client) }
    )

    await waitFor(() => expect(result.current.selectedGroup).toBe("group-1"))
    expect(observations[0]).toEqual({ group: "group-1", loading: true })
    expect(observations).not.toContainEqual({ group: null, loading: false })
    expect(observations).toContainEqual({ group: "group-1", loading: true })
    await act(async () => {
      resolveSchedule()
      await response
    })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
  })

  it("stays loading through asynchronous group selection after an early clear", async () => {
    const client = newClient()
    setAuthFixture({ id: "u1", role: "student", group_id: "group-1" } as UserState)
    let resolveGroups = () => {}
    let resolveSchedule = () => {}
    const groupsResponse = new Promise<{ data: ScheduleGroup[] }>((resolve) => {
      resolveGroups = () => resolve({ data: [{ id: "group-1", name: "Group 1" }] })
    })
    const scheduleResponse = new Promise<{ data: never[] }>((resolve) => {
      resolveSchedule = () => resolve({ data: [] })
    })
    apiGetMock.mockImplementation((url) => {
      if (url === "/groups") return groupsResponse as never
      if (url === "/schedule/group-1") return scheduleResponse as never
      throw new Error("unexpected schedule request")
    })

    const committedLoading: boolean[] = []
    const { result } = renderHook(
      () => {
        const value = useScheduleData()
        useLayoutEffect(() => {
          committedLoading.push(value.isLoading)
        }, [value.isLoading])
        return value
      },
      { wrapper: wrapper(client) }
    )

    expect(result.current.isLoading).toBe(true)
    act(() => {
      result.current.setSelectedGroup("provisional-group")
      result.current.setSelectedGroup(null)
    })
    expect(result.current.selectedGroup).toBeNull()
    await act(async () => {
      resolveGroups()
      await groupsResponse
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe("group-1"))
    expect(result.current.isLoading).toBe(true)
    expect(committedLoading).toEqual([true])
    await act(async () => {
      resolveSchedule()
      await scheduleResponse
    })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(committedLoading).toEqual([true, false])
  })

  it("reads SSR-prefetched groups cache without re-fetching network", async () => {
    const groups: ScheduleGroup[] = [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ]
    const client = newClient()

    // Simulate SSR loader: ensureQueryData(scheduleGroupsQueryOptions())
    // populates the cache. Cache identity must match exactly.
    const opts = scheduleGroupsQueryOptions()
    client.setQueryData(opts.queryKey, groups)

    setAuthFixture({ id: "u1", role: "admin", group_id: null } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => {
      expect(result.current.groups).toEqual(groups)
    })

    // Critical assertion: groups query consumed cache, no network call fired.
    expect(apiGetMock).not.toHaveBeenCalledWith("/groups", expect.anything())
  })

  it("auto-selects user.group_id from prefetched groups cache", async () => {
    const groups: ScheduleGroup[] = [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)

    setAuthFixture({
      id: "u1",
      role: "student",
      group_id: "group-2",
    } as UserState)

    // Mock /schedule/{groupId} response — auto-select effect should fire it
    // once group_id is resolved on next tick.
    apiGetMock.mockResolvedValueOnce({ data: [], status: 200 })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => {
      expect(result.current.selectedGroup).toBe("group-2")
    })
    expect(result.current.isOwnGroupSelected).toBe(true)

    // Schedule query for the user's group should have fired.
    await waitFor(() => {
      expect(apiGetMock).toHaveBeenCalledWith("/schedule/group-2", expect.anything())
    })
  })

  it("falls back to first group when user.group_id is not in groups list", async () => {
    const groups: ScheduleGroup[] = [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)

    setAuthFixture({
      id: "u1",
      role: "student",
      group_id: "group-MISSING",
    } as UserState)

    apiGetMock.mockResolvedValueOnce({ data: [], status: 200 })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => {
      // Auto-select falls back to groups[0] since user.group_id doesn't exist.
      expect(result.current.selectedGroup).toBe("group-1")
    })
    // That stand-in group is not the student's own.
    expect(result.current.isOwnGroupSelected).toBe(false)
  })

  it.each([
    ["a teacher", { id: "u-teacher", role: "teacher", group_id: null }],
    ["an admin", { id: "u-admin", role: "admin", group_id: "group-1" }],
    ["a student without a group", { id: "u-nogroup", role: "student", group_id: null }],
  ])("does not treat the group %s browses as their own", async (_who, user) => {
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-1", name: "Group 1" }])
    setAuthFixture(user as UserState)
    apiGetMock.mockResolvedValueOnce({ data: [], status: 200 })

    const { result } = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })

    await waitFor(() => expect(result.current.selectedGroup).toBe("group-1"))
    expect(result.current.isOwnGroupSelected).toBe(false)
  })

  it("is not own-group for a student who switched to another group", async () => {
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ])
    setAuthFixture({ id: "u1", role: "student", group_id: "group-2" } as UserState)
    apiGetMock.mockResolvedValue({ data: [], status: 200 })
    const { result } = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    await waitFor(() => expect(result.current.isOwnGroupSelected).toBe(true))

    act(() => result.current.setSelectedGroup("group-1"))

    expect(result.current.isOwnGroupSelected).toBe(false)
  })

  it("does not select a group while the available group list is empty", async () => {
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [])
    setAuthFixture({
      id: "u-empty",
      role: "admin",
      group_id: null,
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => expect(result.current.groups).toEqual([]))
    expect(result.current.selectedGroup).toBeNull()
    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it("keeps an anonymous user's group selection empty when public groups are available", () => {
    const client = newClient()
    const groups = [{ id: "group-public", name: "Public" }]
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
      { id: "group-private", name: "Private" },
    ])
    client.setQueryData(anonymousScheduleGroupsQueryKey, groups)
    setAuthFixture(null)

    const { result } = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    expect(result.current.groups).toEqual(groups)
    expect(result.current.selectedGroup).toBeNull()
    expect(result.current.isLoading).toBe(false)
    expect(apiGetMock).not.toHaveBeenCalled()

    // Someone who is not signed in reads a chosen group and changes nothing in it.
    act(() => result.current.setSelectedGroup("group-public"))
    expect(result.current.selectedGroup).toBe("group-public")
    expect(result.current.captureScheduleReceipt()).toBeUndefined()
  })

  it("preserves a schedule query error after initial group selection", async () => {
    vi.useFakeTimers()
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-1", name: "Group 1" }])
    setAuthFixture({ id: "u1", role: "student", group_id: "group-1" } as UserState)
    const failure = new Error("schedule unavailable")
    apiGetMock.mockRejectedValue(failure)

    const { result } = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    expect(result.current.selectedGroup).toBe("group-1")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })
    expect(apiGetMock).toHaveBeenCalledTimes(3)
    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBe(failure)
  })

  it("leaves loading and exposes an error when groups cannot be loaded", async () => {
    vi.useFakeTimers()
    const client = newClient()
    setAuthFixture({ id: "u1", role: "student", group_id: "group-1" } as UserState)
    const failure = new Error("groups unavailable")
    apiGetMock.mockRejectedValue(failure)

    const { result } = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    expect(result.current.isLoading).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })
    expect(apiGetMock).toHaveBeenCalledTimes(3)
    expect(result.current.selectedGroup).toBeNull()
    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBe(failure)
  })

  it("preserves an explicitly cleared selection until group data changes", async () => {
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-1", name: "Group 1" }])
    client.setQueryData(pageScheduleQueryOptions("group-1", false, "en").queryKey, [])
    setAuthFixture({ id: "u1", role: "student", group_id: "group-1" } as UserState)

    const { result } = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })
    expect(result.current.selectedGroup).toBe("group-1")
    act(() => result.current.setSelectedGroup(null))
    expect(result.current.selectedGroup).toBeNull()
    expect(result.current.isLoading).toBe(false)
    act(() => {
      client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
        { id: "group-1", name: "Updated group" },
      ])
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe("group-1"))
  })

  it("reselects a cleared group when the authenticated user's group changes", async () => {
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ])
    client.setQueryData(pageScheduleQueryOptions("group-1", false, "en").queryKey, [])
    client.setQueryData(pageScheduleQueryOptions("group-2", false, "en").queryKey, [])
    setAuthFixture({ id: "u1", role: "student", group_id: "group-1" } as UserState)
    const { result, rerender } = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })

    act(() => result.current.setSelectedGroup(null))
    expect(result.current.selectedGroup).toBeNull()
    act(() => {
      setAuthFixture({ id: "u1", role: "student", group_id: "group-2" } as UserState)
      rerender()
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe("group-2"))
  })

  it("applies a functional group selection from the first committed view", () => {
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ])
    client.setQueryData(pageScheduleQueryOptions("group-1", false, "en").queryKey, [])
    client.setQueryData(pageScheduleQueryOptions("group-2", false, "en").queryKey, [])
    setAuthFixture({ id: "u1", role: "student", group_id: "group-1" } as UserState)
    const firstSelection: (string | null)[] = []

    const { result } = renderHook(
      () => {
        const value = useScheduleData()
        const { selectedGroup, setSelectedGroup } = value
        useLayoutEffect(() => {
          if (firstSelection.length > 0) return
          firstSelection.push(selectedGroup)
          setSelectedGroup((previous) => (previous === "group-1" ? "group-2" : null))
        }, [selectedGroup, setSelectedGroup])
        return value
      },
      { wrapper: wrapper(client) }
    )

    expect(firstSelection).toEqual(["group-1"])
    expect(result.current.selectedGroup).toBe("group-2")
  })

  it("schedule queryKey matches pageScheduleQueryOptions(groupId) shape", () => {
    const opts = pageScheduleQueryOptions("group-test")
    expect(opts.queryKey).toEqual(["schedule", "group", "group-test", "ru"])
  })

  it("groups queryKey shape preserved across factory refactor (cache identity)", () => {
    const opts = scheduleGroupsQueryOptions()
    expect(opts.queryKey).toEqual(["schedule", "groups"])
  })

  /**
   * Full-SSR loader integration test. Asserts the cache-
   * identity invariant for the new sequential prefetch chain:
   *   Loader: ensureQueryData(currentUserQueryOptions())
   *         + ensureQueryData(scheduleGroupsQueryOptions())
   *         + ensureQueryData(pageScheduleQueryOptions(user.group_id))
   * Pre-populating all three cache slots BEFORE useScheduleData renders
   * should yield zero network calls — full SSR-rendered schedule.
   */
  it("reads SSR-prefetched lessons cache for user's group without re-fetching network", async () => {
    const groups: ScheduleGroup[] = [
      { id: "group-A", name: "Group A" },
      { id: "group-B", name: "Group B" },
    ]
    const lessons: Lesson[] = [
      {
        id: "lesson-1",
        group_id: "group-A",
        weekday: "monday",
        start_time: "09:00",
        end_time: "10:30",
        subject: "Math",
        teacher: "Dr. Smith",
        room: "101",
        lesson_type: "lecture",
        parity: "both",
      },
    ]
    const client = newClient()

    // Simulate SSR loader's three ensureQueryData calls populating the cache.
    client.setQueryData(currentUserQueryOptions().queryKey, {
      id: "u1",
      role: "student",
      group_id: "group-A",
    })
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-A", false, "en").queryKey, lessons)

    // useAuth mirrors what AuthProvider would surface from /users/me on hydration.
    setAuthFixture({
      id: "u1",
      role: "student",
      group_id: "group-A",
    } as UserState)

    function ServerProbe() {
      const { selectedGroup, isLoading, rawSchedule } = useScheduleData()
      return (
        <div
          data-group={selectedGroup}
          data-loading={isLoading}
          data-lessons={rawSchedule.length}
        />
      )
    }
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ServerProbe />
      </QueryClientProvider>
    )
    expect(html).not.toContain('data-group="group-A"')
    expect(html).toContain('data-loading="false"')
    expect(html).toContain('data-lessons="0"')

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => {
      expect(result.current.groups).toEqual(groups)
      expect(result.current.selectedGroup).toBe("group-A")
      // useScheduleData exposes prefetched lessons as `rawSchedule` (raw query
      // payload) + `schedule` (parity-filtered subset). Asserting `rawSchedule`
      // matches the SSR-prefetched lessons confirms cache identity.
      expect(result.current.rawSchedule).toEqual(lessons)
    })

    // Critical assertion: NO network calls. All three cache slots consumed.
    expect(apiGetMock).not.toHaveBeenCalled()
  })

  it("applies optimistic updates with refresh", async () => {
    const groups: ScheduleGroup[] = [{ id: "group-object", name: "Object Group" }]
    const lessons = [
      {
        id: "lesson-object",
        group_id: "group-object",
        weekday: "monday",
        start_time: "09:00",
        end_time: "10:30",
        subject: { name: "Object subject" },
        teacher: { name: "Object teacher" },
        room: 101,
        building: { name: "Main" },
        lesson_type: "lecture",
        parity: "both",
      },
      {
        id: "lesson-empty-object",
        group_id: "group-object",
        weekday: "tuesday",
        start_time: "11:00",
        end_time: "12:30",
        subject: {},
        teacher: {},
        room: "202",
        building: "North",
        lesson_type: "seminar",
        parity: "odd",
      },
      {
        id: "lesson-empty-name",
        group_id: "group-object",
        weekday: "wednesday",
        start_time: "13:00",
        end_time: "14:30",
        subject: { name: undefined },
        teacher: { name: undefined },
        room: "303",
        building: "South",
        lesson_type: "lab",
        parity: "even",
      },
    ] as unknown as Lesson[]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-object", false, "en").queryKey, lessons)

    setAuthFixture({
      id: "u-object",
      role: "student",
      group_id: "group-object",
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => {
      expect(result.current.selectedGroup).toBe("group-object")
      expect(result.current.rawSchedule).toHaveLength(3)
    })

    await act(async () => {
      result.current.applyScheduleUpdate((previous) => [
        ...previous,
        { ...lessons[0]!, id: "lesson-added", parity: "both" },
      ])
    })
    expect(
      client.getQueryData(pageScheduleQueryOptions("group-object", false, "en").queryKey)
    ).toHaveLength(4)

    const invalidateQueries = vi.spyOn(client, "invalidateQueries")
    act(() => {
      result.current.refresh()
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: scheduleQueryKey("group-object"),
    })
  })

  it("rolls back a failed save after schedule normalization and QueryClient structural sharing", async () => {
    const groupId = "rollback-structural-sharing"
    const lesson: Lesson = {
      id: "lesson-rollback",
      group_id: groupId,
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:00",
      subject: "Before save",
      teacher: "Teacher",
      room: "101",
      lesson_type: "lecture",
    }
    const other: Lesson = {
      ...lesson,
      id: "lesson-normalized",
      weekday: "Tuesday",
      subject: "Unrelated lesson",
    }
    const client = newClient()
    const scheduleKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: groupId, name: "Group" }])
    // These aliases force useScheduleData's real normalizeLessons callback to
    // canonicalize the cache value on each applyScheduleUpdate call.
    client.setQueryData(scheduleKey, [lesson, other])
    setAuthFixture({
      id: "rollback-user",
      role: "student",
      group_id: groupId,
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe(groupId))
    let previous: Lesson | undefined
    const optimistic: Lesson = { ...lesson, subject: "Saving" }
    let optimisticReceipt: ReturnType<typeof result.current.applyScheduleUpdate>
    await act(async () => {
      optimisticReceipt = result.current.applyScheduleUpdate((rows) => {
        previous = rows.find((row) => row.id === lesson.id)
        return createOptimisticLessonUpdater(lesson.id, optimistic)(rows)
      })
    })
    expect(previous).toEqual(lesson)

    const afterOptimistic = client.getQueryData<Lesson[]>(scheduleKey)!
    const structurallySharedLesson = afterOptimistic.find((row) => row.id === lesson.id)!
    expect(structurallySharedLesson).toEqual(optimistic)
    expect(structurallySharedLesson).not.toBe(optimistic)
    expect(afterOptimistic.find((row) => row.id === other.id)?.weekday).toBe("tuesday")

    const receiptLesson = optimisticReceipt?.schedule.find((row) => row.id === lesson.id)
    expect(receiptLesson).toBe(structurallySharedLesson)
    await act(async () => {
      result.current.applyScheduleUpdate(createRollbackUpdater(receiptLesson!, previous!))
    })

    expect(client.getQueryData<Lesson[]>(scheduleKey)?.find((row) => row.id === lesson.id)).toEqual(
      previous
    )
  })

  it("rolls back only its row while preserving concurrent unrelated changes", async () => {
    const groupId = "rollback-unrelated"
    const target: Lesson = {
      id: "lesson-target",
      group_id: groupId,
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:00",
      subject: "Before save",
    }
    const unrelated: Lesson = {
      ...target,
      id: "lesson-unrelated",
      subject: "Before update",
    }
    const removed: Lesson = {
      ...target,
      id: "lesson-removed",
      subject: "Remove me",
    }
    const client = newClient()
    const scheduleKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: groupId, name: "Group" }])
    client.setQueryData(scheduleKey, [target, unrelated, removed])
    setAuthFixture({
      id: "rollback-user",
      role: "student",
      group_id: groupId,
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe(groupId))
    let previous: Lesson | undefined
    const optimistic = { ...target, subject: "Saving" }
    let optimisticReceipt: ReturnType<typeof result.current.applyScheduleUpdate>
    await act(async () => {
      optimisticReceipt = result.current.applyScheduleUpdate((rows) => {
        previous = rows.find((row) => row.id === target.id)
        return createOptimisticLessonUpdater(target.id, optimistic)(rows)
      })
    })

    await act(async () => {
      result.current.applyScheduleUpdate((rows) => [
        ...rows
          .filter((row) => row.id !== removed.id)
          .map((row) => (row.id === unrelated.id ? { ...row, subject: "Concurrent update" } : row)),
        { ...target, id: "lesson-added", subject: "Concurrent addition" },
      ])
    })
    const receiptLesson = optimisticReceipt?.schedule.find((row) => row.id === target.id)
    await act(async () => {
      result.current.applyScheduleUpdate(createRollbackUpdater(receiptLesson!, previous!))
    })

    const rows = client.getQueryData<Lesson[]>(scheduleKey)!
    expect(rows.find((row) => row.id === target.id)).toEqual(previous)
    expect(rows.find((row) => row.id === unrelated.id)?.subject).toBe("Concurrent update")
    expect(rows.find((row) => row.id === "lesson-added")?.subject).toBe("Concurrent addition")
    expect(rows.some((row) => row.id === removed.id)).toBe(false)
  })

  it("keeps an authoritative newer edit to the same row after a failed save", async () => {
    const groupId = "rollback-same-row-newer"
    const original: Lesson = {
      id: "lesson-concurrent",
      group_id: groupId,
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:00",
      subject: "Original",
    }
    const client = newClient()
    const scheduleKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: groupId, name: "Group" }])
    client.setQueryData(scheduleKey, [original])
    setAuthFixture({
      id: "rollback-user",
      role: "student",
      group_id: groupId,
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe(groupId))
    let previous: Lesson | undefined
    const optimistic = { ...original, subject: "Saving" }
    let optimisticReceipt: ReturnType<typeof result.current.applyScheduleUpdate>
    await act(async () => {
      optimisticReceipt = result.current.applyScheduleUpdate((rows) => {
        previous = rows.find((row) => row.id === original.id)
        return createOptimisticLessonUpdater(original.id, optimistic)(rows)
      })
    })
    const authoritative = { ...optimistic, subject: "Newer server value" }
    await act(async () => {
      client.setQueryData<Lesson[]>(
        scheduleKey,
        (rows) => rows?.map((row) => (row.id === original.id ? authoritative : row)) ?? []
      )
    })

    await act(async () => {
      const receiptLesson = optimisticReceipt?.schedule.find((row) => row.id === original.id)
      result.current.applyScheduleUpdate(createRollbackUpdater(receiptLesson!, previous!))
    })

    expect(client.getQueryData<Lesson[]>(scheduleKey)?.[0]).toEqual(authoritative)
  })

  it("keeps a fetched value that confirms the optimistic row before a save rejection", async () => {
    const groupId = "rollback-fetched-confirmation"
    const original: Lesson = {
      id: "lesson-confirmed",
      group_id: groupId,
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:00",
      subject: "Before save",
    }
    const client = newClient()
    const scheduleKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: groupId, name: "Group" }])
    client.setQueryData(scheduleKey, [original])
    setAuthFixture({
      id: "rollback-user",
      role: "student",
      group_id: groupId,
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe(groupId))
    let previous: Lesson | undefined
    const optimistic = { ...original, subject: "Saved" }
    let receipt:
      | {
          schedule: Lesson[]
          isCurrent: () => boolean
          invalidate: () => Promise<void>
        }
      | undefined
    await act(async () => {
      receipt = result.current.applyScheduleUpdate((rows) => {
        previous = rows.find((row) => row.id === original.id)
        return createOptimisticLessonUpdater(original.id, optimistic)(rows)
      })
    })
    const receiptLesson = receipt?.schedule.find((row) => row.id === original.id)
    if (!receiptLesson) throw new Error("Expected optimistic lesson in the update receipt")

    apiGetMock.mockResolvedValueOnce({
      data: [{ ...optimistic }],
      status: 200,
    } as never)
    await act(async () => {
      await client.fetchQuery({
        ...pageScheduleQueryOptions(groupId, false, "en"),
        staleTime: 0,
        queryFn: async () => [{ ...optimistic }],
      })
    })
    const fetchedLesson = client.getQueryData<Lesson[]>(scheduleKey)?.[0]
    expect(fetchedLesson).toBe(receiptLesson)
    expect(fetchedLesson?.subject).toBe("Saved")
    expect(receipt?.isCurrent()).toBe(false)

    // Simulate a PATCH acknowledgement failure after the successful refresh.
    const invalidateQueries = vi.spyOn(client, "invalidateQueries")
    await act(async () => {
      if (receipt?.isCurrent()) {
        result.current.applyScheduleUpdate(createRollbackUpdater(receiptLesson!, previous!))
      } else if (receipt) {
        await receipt.invalidate()
      }
    })

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: scheduleQueryKey(groupId),
    })
    expect(client.getQueryData<Lesson[]>(scheduleKey)?.[0]?.subject).toBe("Saved")
  })

  it("invalidates receipts on group changes and unmount using their captured query keys", async () => {
    const groupIds = ["receipt-group-a", "receipt-group-b"] as const
    const lessonFor = (groupId: string): Lesson => ({
      id: `lesson-${groupId}`,
      group_id: groupId,
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:00",
      subject: "Before save",
    })
    const client = newClient()
    const scheduleKeys = groupIds.map(
      (groupId) => pageScheduleQueryOptions(groupId, false, "en").queryKey
    )
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
      { id: groupIds[0], name: "Group A" },
      { id: groupIds[1], name: "Group B" },
    ])
    groupIds.forEach((groupId, index) =>
      client.setQueryData(scheduleKeys[index]!, [lessonFor(groupId)])
    )
    setAuthFixture({
      id: "receipt-admin",
      role: "admin",
      group_id: null,
    } as UserState)

    const queryCache = client.getQueryCache()
    const unsubscriptions: Array<() => void> = []
    const originalSubscribe = queryCache.subscribe.bind(queryCache)
    vi.spyOn(queryCache, "subscribe").mockImplementation((listener) => {
      const unsubscribe = originalSubscribe(listener)
      const trackedUnsubscribe = vi.fn(unsubscribe)
      unsubscriptions.push(trackedUnsubscribe)
      return trackedUnsubscribe
    })

    const { result, unmount } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe(groupIds[0]))
    let firstReceipt:
      | {
          schedule: Lesson[]
          isCurrent: () => boolean
          invalidate: () => Promise<void>
        }
      | undefined
    act(() => {
      firstReceipt = result.current.applyScheduleUpdate((rows) =>
        rows.map((row) => ({ ...row, subject: "Saving group A" }))
      )
    })
    expect(firstReceipt?.isCurrent()).toBe(true)

    const invalidateQueries = vi.spyOn(client, "invalidateQueries")
    act(() => result.current.setSelectedGroup(groupIds[1]))
    await waitFor(() => expect(result.current.selectedGroup).toBe(groupIds[1]))
    expect(firstReceipt?.isCurrent()).toBe(false)
    await act(async () => firstReceipt?.invalidate())
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: scheduleQueryKey(groupIds[0]),
    })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: OWN_LESSONS_QUERY_KEY })
    expect(client.getQueryState(scheduleKeys[1]!)?.isInvalidated).toBe(false)
    expect(unsubscriptions).toHaveLength(2)
    expect(unsubscriptions[0]).toHaveBeenCalledOnce()
    expect(unsubscriptions[1]).not.toHaveBeenCalled()

    let secondReceipt:
      | {
          schedule: Lesson[]
          isCurrent: () => boolean
          invalidate: () => Promise<void>
        }
      | undefined
    act(() => {
      secondReceipt = result.current.applyScheduleUpdate((rows) =>
        rows.map((row) => ({ ...row, subject: "Saving group B" }))
      )
    })
    expect(secondReceipt?.isCurrent()).toBe(true)
    unmount()
    expect(secondReceipt?.isCurrent()).toBe(false)
    invalidateQueries.mockClear()
    await act(async () => secondReceipt?.invalidate())
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: scheduleQueryKey(groupIds[1]),
    })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: OWN_LESSONS_QUERY_KEY })
    expect(unsubscriptions[1]).toHaveBeenCalledOnce()
  })

  it("does not resurrect a row deleted while a save is pending", async () => {
    const groupId = "rollback-same-row-deleted"
    const original: Lesson = {
      id: "lesson-deleted",
      group_id: groupId,
      weekday: "Monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:00",
      subject: "Original",
    }
    const client = newClient()
    const scheduleKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: groupId, name: "Group" }])
    client.setQueryData(scheduleKey, [original])
    setAuthFixture({
      id: "rollback-user",
      role: "student",
      group_id: groupId,
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })
    await waitFor(() => expect(result.current.selectedGroup).toBe(groupId))
    let previous: Lesson | undefined
    const optimistic = { ...original, subject: "Saving" }
    let optimisticReceipt: ReturnType<typeof result.current.applyScheduleUpdate>
    await act(async () => {
      optimisticReceipt = result.current.applyScheduleUpdate((rows) => {
        previous = rows.find((row) => row.id === original.id)
        return createOptimisticLessonUpdater(original.id, optimistic)(rows)
      })
    })
    await act(async () => {
      result.current.applyScheduleUpdate((rows) => rows.filter((row) => row.id !== original.id))
    })

    await act(async () => {
      const receiptLesson = optimisticReceipt?.schedule.find((row) => row.id === original.id)
      result.current.applyScheduleUpdate(createRollbackUpdater(receiptLesson!, previous!))
    })

    expect(client.getQueryData<Lesson[]>(scheduleKey)).toEqual([])
  })

  it("skips unknown calendar days and safely handles empty optimistic cache", async () => {
    const groups: ScheduleGroup[] = [{ id: "group-defensive", name: "Defensive Group" }]
    const lessons: Lesson[] = [
      {
        id: "lesson-sunday",
        group_id: "group-defensive",
        weekday: "sunday",
        start_time: "09:00",
        end_time: "10:00",
        subject: "Sunday lesson",
        teacher: "Dr. Sunday",
        room: "101",
        lesson_type: "lecture",
        parity: "both",
      },
      {
        id: "lesson-unknown-day",
        group_id: "group-defensive",
        weekday: "not-a-weekday",
        start_time: "11:00",
        end_time: "12:00",
        subject: "Unknown day",
        teacher: "Dr. Unknown",
        room: "102",
        lesson_type: "seminar",
        parity: "both",
      },
    ]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-defensive", false, "en").queryKey, lessons)
    setAuthFixture({
      id: "u-defensive",
      role: "student",
      group_id: "group-defensive",
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => {
      expect(result.current.selectedGroup).toBe("group-defensive")
      expect(result.current.rawSchedule).toHaveLength(2)
    })

    const scheduleKey = pageScheduleQueryOptions("group-defensive", false, "en").queryKey
    client.setQueryData(scheduleKey, null)
    await waitFor(() => expect(result.current.rawSchedule).toEqual([]))

    act(() => {
      result.current.applyScheduleUpdate((previous) => [
        ...previous,
        { ...lessons[0]!, id: "lesson-added-after-empty-cache" },
      ])
    })
    expect(client.getQueryData(scheduleKey)).toEqual([
      expect.objectContaining({ id: "lesson-added-after-empty-cache" }),
    ])

    const noGroupClient = newClient()
    act(() => setAuthFixture(null))
    noGroupClient.setQueryData(scheduleGroupsQueryOptions(true).queryKey, [])
    const noGroup = renderHook(() => useScheduleData(), {
      wrapper: wrapper(noGroupClient),
    })
    expect(() => {
      noGroup.result.current.applyScheduleUpdate((previous) => previous)
      noGroup.result.current.refresh()
    }).not.toThrow()
  })

  it("treats a synchronously removed schedule query as an unresolved update scope", async () => {
    const groupId = "group-scope-remove"
    const groups: ScheduleGroup[] = [{ id: groupId, name: "Scope Remove" }]
    const lessons: Lesson[] = [
      {
        id: "lesson-scope-remove",
        group_id: groupId,
        weekday: "monday",
        start_time: "09:00",
        end_time: "10:00",
        subject: "Scope remove lesson",
        parity: "both",
      },
    ]
    const client = newClient()
    const scheduleKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryDefaults(scheduleKey, { initialData: lessons })
    setAuthFixture({ id: "u-scope-remove", role: "student", group_id: groupId } as UserState)

    const cache = client.getQueryCache()
    const queryHash = client.defaultQueryOptions(
      pageScheduleQueryOptions(groupId, false, "en")
    ).queryHash
    let matchingAddedEvents = 0
    let absentDuringAddedEvent = false
    const unsubscribe: (() => void) | undefined = cache.subscribe((event) => {
      if (event.type !== "added" || event.query.queryHash !== queryHash) return
      matchingAddedEvents += 1
      cache.remove(event.query)
      absentDuringAddedEvent = cache.get(queryHash) === undefined
      unsubscribe?.()
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })
    await waitFor(() => {
      expect(result.current.selectedGroup).toBe(groupId)
      expect(result.current.rawSchedule).toEqual(lessons)
      expect(matchingAddedEvents).toBe(1)
      expect(absentDuringAddedEvent).toBe(true)
      expect(cache.find({ queryKey: scheduleKey, exact: true })).toBeDefined()
    })

    const addedLesson: Lesson = { ...lessons[0]!, id: "lesson-added-after-scope-remove" }
    type ApplyScheduleUpdateResult = ReturnType<typeof result.current.applyScheduleUpdate>
    const receiptCapture: { value: ApplyScheduleUpdateResult } = { value: undefined }
    act(() => {
      receiptCapture.value = result.current.applyScheduleUpdate((previous) => [
        ...previous,
        addedLesson,
      ])
    })
    const receipt = receiptCapture.value

    expect(receipt?.schedule).toEqual([...lessons, addedLesson])
    expect(receipt?.isCurrent()).toBe(false)
    expect(client.getQueryData(scheduleKey)).toEqual([...lessons, addedLesson])
    unsubscribe?.()
  })

  it("returns no receipt when QueryClient structural sharing yields no data", async () => {
    const groupId = "group-structural-sharing"
    const groups: ScheduleGroup[] = [{ id: groupId, name: "Structural Sharing" }]
    const lessons: Lesson[] = [
      {
        id: "lesson-structural-sharing",
        group_id: groupId,
        weekday: "tuesday",
        start_time: "11:00",
        end_time: "12:00",
        subject: "Structural sharing lesson",
        parity: "both",
      },
    ]
    const client = newClient()
    const scheduleKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    let structuralSharingCalls = 0
    client.setQueryDefaults(scheduleKey, {
      structuralSharing: (_oldData, newData) => {
        structuralSharingCalls += 1
        return structuralSharingCalls <= 2 ? newData : undefined
      },
    })
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(scheduleKey, lessons)
    expect(structuralSharingCalls).toBe(1)
    expect(client.getQueryData<Lesson[]>(scheduleKey)).toEqual(lessons)
    setAuthFixture({
      id: "u-structural-sharing",
      role: "student",
      group_id: groupId,
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })
    await waitFor(() => {
      expect(result.current.selectedGroup).toBe(groupId)
      expect(result.current.rawSchedule).toEqual(lessons)
    })
    expect(structuralSharingCalls).toBe(1)

    const acceptedLesson: Lesson = { ...lessons[0]!, id: "lesson-positive-control" }
    type ApplyScheduleUpdateResult = ReturnType<typeof result.current.applyScheduleUpdate>
    const positiveReceiptCapture: { value: ApplyScheduleUpdateResult } = { value: undefined }
    act(() => {
      positiveReceiptCapture.value = result.current.applyScheduleUpdate((previous) => [
        ...previous,
        acceptedLesson,
      ])
    })
    const positiveReceipt = positiveReceiptCapture.value
    expect(structuralSharingCalls).toBe(2)
    expect(positiveReceipt?.schedule).toEqual([...lessons, acceptedLesson])
    expect(positiveReceipt?.isCurrent()).toBe(true)
    expect(client.getQueryData(scheduleKey)).toEqual([...lessons, acceptedLesson])

    const declinedLesson: Lesson = { ...lessons[0]!, id: "lesson-declined-control" }
    const declinedReceiptCapture: { value: ApplyScheduleUpdateResult } = { value: undefined }
    act(() => {
      declinedReceiptCapture.value = result.current.applyScheduleUpdate((previous) => [
        ...previous,
        declinedLesson,
      ])
    })
    const declinedReceipt = declinedReceiptCapture.value
    expect(structuralSharingCalls).toBe(3)
    expect(declinedReceipt).toBeUndefined()
    expect(client.getQueryData(scheduleKey)).toBeUndefined()
  })

  it("skips today calculations on Sunday", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))

    const groups: ScheduleGroup[] = [{ id: "group-falsy", name: "Falsy Group" }]
    const lessons = [
      {
        id: undefined,
        group_id: "group-falsy",
        weekday: "monday",
        start_time: undefined,
        end_time: null,
        subject: 0,
        teacher: null,
        room: 0,
        building: null,
        lesson_type: undefined,
        parity: undefined,
      },
    ] as unknown as Lesson[]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-falsy", false, "en").queryKey, lessons)
    setAuthFixture({
      id: "u-falsy",
      role: "student",
      group_id: "group-falsy",
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => {
      expect(result.current.selectedGroup).toBe("group-falsy")
      expect(result.current.rawSchedule).toHaveLength(1)
      expect(result.current.hasToday).toBe(false)
      expect(result.current.todayLessons).toEqual([])
    })
  })

  it("sorts the current weekday lessons and excludes parity mismatches", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-08-15T12:00:00.000Z"))

    const groups: ScheduleGroup[] = [{ id: "group-today", name: "Today Group" }]
    const lessons: Lesson[] = [
      {
        id: "later",
        group_id: "group-today",
        weekday: "saturday",
        start_time: "11:00",
        end_time: "12:00",
        subject: "Later",
        teacher: "Teacher",
        room: "2",
        lesson_type: "lecture",
        parity: "both",
      },
      {
        id: "earlier",
        group_id: "group-today",
        weekday: "saturday",
        start_time: "09:00",
        end_time: "10:00",
        subject: "Earlier",
        teacher: "Teacher",
        room: "1",
        lesson_type: "lecture",
        parity: "both",
      },
      {
        id: "other-parity",
        group_id: "group-today",
        weekday: "saturday",
        start_time: "08:00",
        end_time: "09:00",
        subject: "Other parity",
        teacher: "Teacher",
        room: "0",
        lesson_type: "lecture",
        parity: "even",
      },
    ]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-today", false, "en").queryKey, lessons)
    setAuthFixture({
      id: "u-today",
      role: "student",
      group_id: "group-today",
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: campusWrapper(client, "UTC"),
    })

    await waitFor(() => expect(result.current.selectedGroup).toBe("group-today"))
    expect(result.current.hasToday).toBe(true)
    expect(result.current.todayLessons.map((lesson) => lesson.id)).toEqual(["earlier", "later"])
  })

  it("starts on the parity of the current ISO week, not always the odd week", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // 2026-08-19 is a Wednesday in ISO week 34, an even week.
    vi.setSystemTime(new Date("2026-08-19T12:00:00.000Z"))

    const groups: ScheduleGroup[] = [{ id: "group-even", name: "Even Group" }]
    const lessons: Lesson[] = [
      {
        id: "odd-only",
        group_id: "group-even",
        weekday: "wednesday",
        start_time: "09:00",
        end_time: "10:00",
        subject: "Odd week",
        teacher: "Teacher",
        room: "1",
        lesson_type: "lecture",
        parity: "odd",
      },
      {
        id: "even-only",
        group_id: "group-even",
        weekday: "wednesday",
        start_time: "11:00",
        end_time: "12:00",
        subject: "Even week",
        teacher: "Teacher",
        room: "2",
        lesson_type: "lecture",
        parity: "even",
      },
    ]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-even", false, "en").queryKey, lessons)
    setAuthFixture({
      id: "u-even",
      role: "student",
      group_id: "group-even",
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: campusWrapper(client, "UTC"),
    })

    await waitFor(() => expect(result.current.selectedGroup).toBe("group-even"))
    expect(result.current.currentParity).toBe("even")
    expect(result.current.todayLessons.map((lesson) => lesson.id)).toEqual(["even-only"])
  })

  it.each([
    { timeZone: "UTC", parity: "even" },
    { timeZone: "Europe/Moscow", parity: "odd" },
  ])("initializes parity in the configured campus zone $timeZone", async ({ timeZone, parity }) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // The same instant is Sunday/week 42 in UTC and Monday/week 43 in Moscow.
    vi.setSystemTime(new Date("2026-10-18T21:30:00.000Z"))
    const groups: ScheduleGroup[] = [{ id: "group-boundary", name: "Boundary" }]
    const lessons: Lesson[] = [
      {
        id: "odd-only",
        group_id: "group-boundary",
        weekday: "monday",
        start_time: "09:00",
        end_time: "10:00",
        subject: "Odd week",
        teacher: "Teacher",
        room: "1",
        lesson_type: "lecture",
        parity: "odd",
      },
      {
        id: "even-only",
        group_id: "group-boundary",
        weekday: "monday",
        start_time: "11:00",
        end_time: "12:00",
        subject: "Even week",
        teacher: "Teacher",
        room: "2",
        lesson_type: "lecture",
        parity: "even",
      },
    ]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-boundary", false, "en").queryKey, lessons)
    setAuthFixture({
      id: "u-boundary",
      role: "student",
      group_id: "group-boundary",
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <CampusTimezoneProvider timeZone={timeZone}>{children}</CampusTimezoneProvider>
        </QueryClientProvider>
      ),
    })

    await waitFor(() => expect(result.current.selectedGroup).toBe("group-boundary"))
    expect(result.current.currentParity).toBe(parity)
    expect(result.current.schedule.map((lesson) => lesson.id)).toEqual([parity + "-only"])
  })

  it("lists lesson days for the month the mini-calendar shows, not only today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-08-15T12:00:00.000Z"))

    const groups: ScheduleGroup[] = [{ id: "group-cal", name: "Calendar Group" }]
    const lessons: Lesson[] = [
      {
        id: "monday",
        group_id: "group-cal",
        weekday: "monday",
        start_time: "09:00",
        end_time: "10:00",
        subject: "Weekly",
        teacher: "Teacher",
        room: "1",
        lesson_type: "lecture",
        parity: "both",
      },
      {
        id: "unknown-weekday",
        group_id: "group-cal",
        weekday: "not-a-weekday",
        start_time: "09:00",
        end_time: "10:00",
        subject: "Ignored",
        teacher: "Teacher",
        room: "2",
        lesson_type: "lecture",
        parity: "both",
      },
    ]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-cal", false, "en").queryKey, lessons)
    setAuthFixture({
      id: "u-cal",
      role: "student",
      group_id: "group-cal",
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => expect(result.current.selectedGroup).toBe("group-cal"))
    // September 2026: the Mondays are the 7th, 14th, 21st and 28th.
    const september = [...result.current.lessonDaysForMonth(new Date(2026, 8, 1))]
    expect(september.sort((a, b) => a - b)).toEqual([7, 14, 21, 28])
  })

  it("normalizes nullish persistence fields without throwing", async () => {
    const groups: ScheduleGroup[] = [{ id: "group-nullish", name: "Nullish Group" }]
    const lessons = [
      {
        id: "lesson-nullish",
        group_id: "group-nullish",
        weekday: null,
        start_time: null,
        end_time: undefined,
        subject: null,
        teacher: undefined,
        room: null,
        building: undefined,
        lesson_type: null,
        parity: null,
      },
    ] as unknown as Lesson[]
    const client = newClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-nullish", false, "en").queryKey, lessons)
    setAuthFixture({
      id: "u-nullish",
      role: "student",
      group_id: "group-nullish",
    } as UserState)

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: wrapper(client),
    })

    await waitFor(() => {
      expect(result.current.selectedGroup).toBe("group-nullish")
      expect(result.current.rawSchedule).toEqual(lessons)
    })
  })

  it.each([
    {
      zone: "UTC",
      parity: "even",
      day: -1,
      today: [],
      current: null,
      next: null,
    },
    {
      zone: "Europe/Moscow",
      parity: "odd",
      day: 0,
      today: ["odd-early", "odd-late"],
      current: "odd-early",
      next: "odd-late",
    },
  ])("uses the $zone campus day and clock at the week boundary", async (expected) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-18T21:30:00Z"))
    const groupId = "campus-boundary"
    const client = campusBoundaryClient(groupId)
    const { result } = renderHook(() => useScheduleData(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <CampusTimezoneProvider timeZone={expected.zone}>{children}</CampusTimezoneProvider>
        </QueryClientProvider>
      ),
    })

    await waitFor(() => expect(result.current.selectedGroup).toBe(groupId))
    expect(result.current.currentParity).toBe(expected.parity)
    expect(result.current.todayIdx).toBe(expected.day)
    expect(result.current.hasToday).toBe(expected.day >= 0)
    expect(result.current.todayLessons.map((lesson) => lesson.id)).toEqual(expected.today)
    expect(result.current.currentLesson?.id ?? null).toBe(expected.current)
    expect(result.current.nextLesson?.id ?? null).toBe(expected.next)
  })

  it("updates automatic parity after campus timezone resolution and refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-18T21:30:00Z"))
    const groupId = "campus-refresh"
    const client = campusBoundaryClient(groupId)
    let timeZone: string | null = null
    const contextWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <CampusTimezoneProvider timeZone={timeZone}>{children}</CampusTimezoneProvider>
      </QueryClientProvider>
    )
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ campus_timezone: "UTC" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    )
    try {
      const { result, rerender } = renderHook(
        () => ({ data: useScheduleData(), timeZone: useCampusTimezone() }),
        { wrapper: contextWrapper }
      )
      await waitFor(() => {
        expect(result.current.timeZone).toBe("UTC")
        expect(result.current.data.selectedGroup).toBe(groupId)
        expect(result.current.data.currentParity).toBe("even")
      })

      timeZone = "Europe/Moscow"
      rerender()
      await waitFor(() => {
        expect(result.current.timeZone).toBe("Europe/Moscow")
        expect(result.current.data.currentParity).toBe("odd")
      })
      expect(result.current.data.schedule.map((lesson) => lesson.id)).toEqual([
        "odd-early",
        "odd-late",
      ])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("preserves an explicit current-parity choice and queued functional updates", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-18T21:30:00Z"))
    const groupId = "campus-manual"
    const client = campusBoundaryClient(groupId)
    let timeZone = "UTC"
    const contextWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <CampusTimezoneProvider timeZone={timeZone}>{children}</CampusTimezoneProvider>
      </QueryClientProvider>
    )
    const { result, rerender } = renderHook(() => useScheduleData(), {
      wrapper: contextWrapper,
    })
    await waitFor(() => {
      expect(result.current.selectedGroup).toBe(groupId)
      expect(result.current.currentParity).toBe("even")
    })

    act(() => result.current.setCurrentParity((previous) => previous))
    timeZone = "Europe/Moscow"
    rerender()
    expect(result.current.currentParity).toBe("even")
    expect(result.current.schedule.map((lesson) => lesson.id)).toEqual(["even-only"])

    act(() => {
      result.current.setCurrentParity((previous) => (previous === "even" ? "odd" : "even"))
      result.current.setCurrentParity((previous) => (previous === "even" ? "odd" : "even"))
    })
    expect(result.current.currentParity).toBe("even")

    act(() => result.current.setCurrentParity("odd"))
    expect(result.current.currentParity).toBe("odd")
    expect(result.current.schedule.map((lesson) => lesson.id)).toEqual(["odd-early", "odd-late"])
  })

  it.each([
    { zone: "UTC", parity: "even", day: -1, today: [], next: null },
    {
      zone: "Europe/Moscow",
      parity: "odd",
      day: 0,
      today: ["odd-early", "odd-late"],
      next: "odd-early",
    },
  ])("refreshes the $zone campus date after a hidden boundary", async (expected) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
    vi.setSystemTime(new Date("2026-10-18T20:59:30Z"))
    const groupId = "campus-midnight"
    const client = campusBoundaryClient(groupId)
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "hidden"
    let unmount: (() => void) | undefined
    try {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      })
      const rendered = renderHook(() => useScheduleData(), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>
            <CampusTimezoneProvider timeZone={expected.zone}>{children}</CampusTimezoneProvider>
          </QueryClientProvider>
        ),
      })
      unmount = rendered.unmount
      await waitFor(() => expect(rendered.result.current.selectedGroup).toBe(groupId))
      expect(rendered.result.current.currentParity).toBe("even")
      expect(rendered.result.current.todayIdx).toBe(-1)
      expect(rendered.result.current.hasToday).toBe(false)

      await act(async () => {
        vi.advanceTimersByTime(30_000)
      })
      expect(rendered.result.current.todayIdx).toBe(-1)
      visibility = "visible"
      act(() => document.dispatchEvent(new Event("visibilitychange")))

      await waitFor(() => {
        expect(rendered.result.current.currentParity).toBe(expected.parity)
        expect(rendered.result.current.todayIdx).toBe(expected.day)
      })
      expect(rendered.result.current.hasToday).toBe(expected.day >= 0)
      const today = rendered.result.current.todayLessons.map((lesson) => lesson.id)
      expect(today).toEqual(expected.today)
      expect(rendered.result.current.currentLesson).toBeNull()
      expect(rendered.result.current.nextLesson?.id ?? null).toBe(expected.next)
    } finally {
      unmount?.()
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility)
      } else {
        Reflect.deleteProperty(document, "visibilityState")
      }
      vi.useRealTimers()
    }
  })
})

describe("useScheduleData unavailable campus timezone", () => {
  beforeEach(() => {
    apiGetMock.mockReset()
    useAuthMock.mockReset()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-18T21:30:00.000Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
  })

  it("keeps day and live clock state independent of the host zone while preserving schedule data", async () => {
    async function observeHostZone(
      hostDate: { year: number; month: number; day: number },
      localDay: number,
      localHour: number
    ) {
      const year = vi.spyOn(Date.prototype, "getFullYear").mockReturnValue(hostDate.year)
      const month = vi.spyOn(Date.prototype, "getMonth").mockReturnValue(hostDate.month)
      const date = vi.spyOn(Date.prototype, "getDate").mockReturnValue(hostDate.day)
      const day = vi.spyOn(Date.prototype, "getDay").mockReturnValue(localDay)
      const hours = vi.spyOn(Date.prototype, "getHours").mockReturnValue(localHour)
      const minutes = vi.spyOn(Date.prototype, "getMinutes").mockReturnValue(30)
      const groupId = "unknown-zone-" + localDay + "-" + localHour
      const client = campusBoundaryClient(groupId)
      const rendered = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })

      try {
        await waitFor(() => expect(rendered.result.current.selectedGroup).toBe(groupId))
        return {
          nowEpoch: rendered.result.current.nowTick.getTime(),
          todayIdx: rendered.result.current.todayIdx,
          hasToday: rendered.result.current.hasToday,
          today: rendered.result.current.todayLessons.map((lesson) => lesson.id),
          current: rendered.result.current.currentLesson?.id ?? null,
          next: rendered.result.current.nextLesson?.id ?? null,
          timeLeftText: rendered.result.current.timeLeftText,
          currentParity: rendered.result.current.currentParity,
          conflictedIds: [...rendered.result.current.conflictedIds],
          schedule: rendered.result.current.schedule.map((lesson) => lesson.id),
          rawSchedule: rendered.result.current.rawSchedule.map((lesson) => lesson.id),
        }
      } finally {
        rendered.unmount()
        year.mockRestore()
        month.mockRestore()
        date.mockRestore()
        day.mockRestore()
        hours.mockRestore()
        minutes.mockRestore()
      }
    }

    const utcHost = await observeHostZone({ year: 2026, month: 9, day: 18 }, 0, 21)
    const moscowHost = await observeHostZone({ year: 2026, month: 9, day: 19 }, 1, 0)

    expect(utcHost).toEqual(moscowHost)
    expect(utcHost).toMatchObject({
      nowEpoch: new Date("2026-10-18T21:30:00.000Z").getTime(),
      todayIdx: -1,
      hasToday: false,
      today: [],
      current: null,
      next: null,
      timeLeftText: "",
      currentParity: null,
      conflictedIds: [],
      schedule: ["odd-early", "even-only", "odd-late"],
      rawSchedule: ["odd-early", "even-only", "odd-late"],
    })
  })

  it("shows both parities while automatic parity is unknown and honors explicit choices", async () => {
    const groupId = "unknown-zone-manual-parity"
    const client = campusBoundaryClient(groupId)
    const rendered = renderHook(() => useScheduleData(), { wrapper: wrapper(client) })

    await waitFor(() => expect(rendered.result.current.selectedGroup).toBe(groupId))
    expect(rendered.result.current.currentParity).toBeNull()
    expect(rendered.result.current.schedule.map((lesson) => lesson.id)).toEqual([
      "odd-early",
      "even-only",
      "odd-late",
    ])

    act(() => rendered.result.current.setCurrentParity("even"))
    expect(rendered.result.current.currentParity).toBe("even")
    expect(rendered.result.current.schedule.map((lesson) => lesson.id)).toEqual(["even-only"])

    act(() => rendered.result.current.setCurrentParity("odd"))
    expect(rendered.result.current.currentParity).toBe("odd")
    expect(rendered.result.current.schedule.map((lesson) => lesson.id)).toEqual([
      "odd-early",
      "odd-late",
    ])
  })

  it("restores campus day and live lesson state when the authoritative zone resolves", async () => {
    let resolveConfig!: (response: Response) => void
    const pendingConfig = new Promise<Response>((resolve) => {
      resolveConfig = resolve
    })
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockReturnValue(pendingConfig)
    const groupId = "unknown-zone-recovery"
    const client = campusBoundaryClient(groupId)
    const timezoneWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <CampusTimezoneProvider timeZone={null}>{children}</CampusTimezoneProvider>
      </QueryClientProvider>
    )
    const rendered = renderHook(() => useScheduleData(), { wrapper: timezoneWrapper })

    try {
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
      expect(rendered.result.current.nowTick.getTime()).toBe(
        new Date("2026-10-18T21:30:00.000Z").getTime()
      )
      expect(rendered.result.current.currentParity).toBeNull()
      expect(rendered.result.current.todayIdx).toBe(-1)
      expect(rendered.result.current.hasToday).toBe(false)
      expect(rendered.result.current.todayLessons).toEqual([])
      expect(rendered.result.current.currentLesson).toBeNull()
      expect(rendered.result.current.nextLesson).toBeNull()
      expect(rendered.result.current.rawSchedule).toHaveLength(3)

      await act(async () => {
        resolveConfig(
          new Response(JSON.stringify({ campus_timezone: "Europe/Moscow" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
        await pendingConfig
      })

      await waitFor(() => {
        expect(rendered.result.current.currentParity).toBe("odd")
        expect(rendered.result.current.todayIdx).toBe(0)
        expect(rendered.result.current.hasToday).toBe(true)
        expect(rendered.result.current.todayLessons.map((lesson) => lesson.id)).toEqual([
          "odd-early",
          "odd-late",
        ])
        expect(rendered.result.current.currentLesson?.id).toBe("odd-early")
        expect(rendered.result.current.nextLesson?.id).toBe("odd-late")
      })
      expect(rendered.result.current.nowTick.getTime()).toBe(
        new Date("2026-10-18T21:30:00.000Z").getTime()
      )
    } finally {
      rendered.unmount()
      fetchSpy.mockRestore()
    }
  })
})

describe("useScheduleData cross-locale cache invalidation", () => {
  beforeEach(() => {
    apiGetMock.mockReset()
    useAuthMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
  })

  function seedCrossLocaleCache(groupId: string) {
    const client = createQueryClient()
    const ruKey = pageScheduleQueryOptions(groupId, false, "ru").queryKey
    const enKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    const lesson: Lesson = {
      id: `lesson-${groupId}`,
      group_id: groupId,
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:30",
      subject: "Cross-locale lesson",
      teacher: "Teacher",
      room: "101",
      lesson_type: "lecture",
    }
    setAuthFixture({
      id: `user-${groupId}`,
      role: "student",
      group_id: groupId,
    } as UserState)
    client.setQueryData(scheduleGroupsQueryOptions(false, "ru").queryKey, [
      { id: groupId, name: "Group" },
    ])
    client.setQueryData(ruKey, [lesson])
    client.setQueryData(enKey, [lesson])
    const ruI18n = createI18nInstance("ru")
    const ruWrapper = ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={ruI18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    return { client, ruKey, enKey, ruWrapper }
  }

  it("invalidates both ru and en cached schedules when refresh runs", async () => {
    const { client, ruKey, enKey, ruWrapper } = seedCrossLocaleCache("cross-locale-refresh")
    apiGetMock.mockImplementation(() => new Promise(() => {}))
    const view = renderHook(() => useScheduleData(), { wrapper: ruWrapper })
    try {
      await waitFor(() => expect(view.result.current.selectedGroup).toBe("cross-locale-refresh"))
      expect(client.getQueryState(ruKey)?.isInvalidated).toBe(false)
      expect(client.getQueryState(enKey)?.isInvalidated).toBe(false)

      act(() => {
        view.result.current.refresh()
      })

      expect(client.getQueryState(ruKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(enKey)?.isInvalidated).toBe(true)
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("invalidates both ru and en cached schedules when a captured receipt invalidates", async () => {
    const { client, ruKey, enKey, ruWrapper } = seedCrossLocaleCache("cross-locale-receipt")
    const view = renderHook(() => useScheduleData(), { wrapper: ruWrapper })
    try {
      await waitFor(() => expect(view.result.current.selectedGroup).toBe("cross-locale-receipt"))
      const receipt = view.result.current.captureScheduleReceipt()
      expect(receipt).toBeDefined()
      expect(client.getQueryState(ruKey)?.isInvalidated).toBe(false)
      expect(client.getQueryState(enKey)?.isInvalidated).toBe(false)

      view.unmount()
      await act(async () => {
        await receipt?.invalidate()
      })

      expect(client.getQueryState(ruKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(enKey)?.isInvalidated).toBe(true)
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("keeps cached lessons across offline language changes for the same group", async () => {
    const client = createQueryClient()
    const ruKey = pageScheduleQueryOptions("group-1", false, "ru").queryKey
    const lesson: Lesson = {
      id: "lesson-group-1-ru",
      group_id: "group-1",
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:30",
      subject: "Offline Russian lesson",
      teacher: "Teacher",
      room: "101",
      lesson_type: "lecture",
    }
    setAuthFixture({
      id: "user-offline-lang",
      role: "student",
      group_id: "group-1",
    } as UserState)
    client.setQueryData(scheduleGroupsQueryOptions(false, "ru").queryKey, [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ])
    client.setQueryData(ruKey, [lesson])
    const i18n = createI18nInstance("ru")
    const testWrapper = ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    apiGetMock.mockImplementation(() => new Promise(() => {}))
    const view = renderHook(() => useScheduleData(), { wrapper: testWrapper })
    try {
      await waitFor(() => {
        expect(view.result.current.selectedGroup).toBe("group-1")
        expect(view.result.current.schedule).toEqual([lesson])
      })

      onlineManager.setOnline(false)
      await act(async () => {
        await i18n.changeLanguage("en")
      })

      expect(view.result.current.schedule).toEqual([lesson])

      act(() => {
        expect(view.result.current.applyScheduleUpdate(() => [])).toBeUndefined()
      })
      expect(view.result.current.schedule).toEqual([lesson])

      act(() => {
        view.result.current.setSelectedGroup("group-2")
      })

      expect(view.result.current.selectedGroup).toBe("group-2")
      expect(view.result.current.schedule).not.toContainEqual(lesson)
    } finally {
      onlineManager.setOnline(true)
      view.unmount()
      client.clear()
    }
  })

  it("uses the most recently updated cached locale as placeholder data", async () => {
    const client = createQueryClient()
    const ruKey = pageScheduleQueryOptions("group-1", false, "ru").queryKey
    const ruRuKey = pageScheduleQueryOptions("group-1", false, "ru-RU").queryKey
    const enUsKey = pageScheduleQueryOptions("group-1", false, "en-US").queryKey
    const baseLesson: Lesson = {
      id: "lesson-base",
      group_id: "group-1",
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:30",
      subject: "Base lesson",
      teacher: "Teacher",
      room: "101",
      lesson_type: "lecture",
    }
    const oldestLesson: Lesson = {
      ...baseLesson,
      id: "lesson-oldest",
      subject: "Oldest Russian lesson",
    }
    const newestLesson: Lesson = {
      ...baseLesson,
      id: "lesson-newest",
      subject: "Newest Russian regional lesson",
    }
    const middleLesson: Lesson = {
      ...baseLesson,
      id: "lesson-middle",
      subject: "Middle English regional lesson",
    }
    setAuthFixture({
      id: "user-newest-placeholder",
      role: "student",
      group_id: "group-1",
    } as UserState)
    client.setQueryData(scheduleGroupsQueryOptions(false, "ru").queryKey, [
      { id: "group-1", name: "Group 1" },
    ])
    client.setQueryData(ruKey, [oldestLesson], { updatedAt: 1_000 })
    client.setQueryData(ruRuKey, [newestLesson], { updatedAt: 3_000 })
    client.setQueryData(enUsKey, [middleLesson], { updatedAt: 2_000 })
    const i18n = createI18nInstance("ru")
    const testWrapper = ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    apiGetMock.mockImplementation(() => new Promise(() => {}))
    const view = renderHook(() => useScheduleData(), { wrapper: testWrapper })
    try {
      await waitFor(() => {
        expect(view.result.current.selectedGroup).toBe("group-1")
        expect(view.result.current.rawSchedule).toEqual([oldestLesson])
      })

      await act(async () => {
        await i18n.changeLanguage("en")
      })

      expect(view.result.current.rawSchedule).toEqual([newestLesson])
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("does not treat idle placeholder schedule data as settled", async () => {
    const client = createQueryClient()
    const ruKey = pageScheduleQueryOptions("group-1", false, "ru").queryKey
    const enKey = pageScheduleQueryOptions("group-1", false, "en").queryKey
    const ruLesson: Lesson = {
      id: "lesson-group-1-ru",
      group_id: "group-1",
      weekday: "monday",
      parity: "both",
      start_time: "09:00",
      end_time: "10:30",
      subject: "Russian lesson",
      teacher: "Teacher",
      room: "101",
      lesson_type: "lecture",
    }
    setAuthFixture({
      id: "user-placeholder-settled",
      role: "student",
      group_id: "group-1",
    } as UserState)
    client.setQueryData(scheduleGroupsQueryOptions(false, "ru").queryKey, [
      { id: "group-1", name: "Group 1" },
    ])
    client.setQueryData(ruKey, [ruLesson])
    const i18n = createI18nInstance("ru")
    const testWrapper = ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    apiGetMock.mockImplementation(() => new Promise(() => {}))
    const view = renderHook(() => useScheduleData(), { wrapper: testWrapper })
    try {
      await waitFor(() => {
        expect(view.result.current.selectedGroup).toBe("group-1")
        expect(view.result.current.isScheduleSettled).toBe(true)
      })

      await act(async () => {
        await i18n.changeLanguage("en")
      })

      expect(view.result.current.rawSchedule).toEqual([ruLesson])

      await act(async () => {
        await client.cancelQueries({ queryKey: enKey, exact: true })
      })

      await waitFor(() => {
        expect(client.getQueryState(enKey)?.fetchStatus).toBe("idle")
      })
      expect(view.result.current.rawSchedule).toEqual([ruLesson])
      expect(view.result.current.isScheduleSettled).toBe(false)
    } finally {
      view.unmount()
      client.clear()
    }
  })
})

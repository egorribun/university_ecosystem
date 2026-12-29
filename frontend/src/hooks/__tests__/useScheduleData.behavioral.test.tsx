// Behavioral tests for useScheduleData identity scoping, offline persistence, and calendar logic.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { createInstance, type i18n as I18nInstance } from "i18next"
import { useEffect, useLayoutEffect, type PropsWithChildren, type ReactNode } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  anonymousScheduleGroupsQueryKey,
  anonymousScheduleQueryKey,
  pageScheduleQueryOptions,
  scheduleGroupsQueryOptions,
} from "@/api/hooks/schedule"
import { getQueryCacheIdentity, setQueryCacheIdentity } from "@/app/queryClient"
import type { Lesson, ScheduleGroup } from "@/components/schedule/scheduleUtils"
import { AuthContext } from "@/contexts/AuthContext"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { useScheduleData, type ScheduleUpdateReceipt } from "@/hooks/useScheduleData"
import { SSR_STUB_USER_ID } from "@/stores/authIdentity"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import type { User } from "@/types/User"
import { deferred } from "@/tests/helpers/testHarness"

type ApiClientModule = typeof import("@/api/client")

const hoisted = vi.hoisted(() => ({
  apiGet: vi.fn<(url: string, config?: unknown) => Promise<{ data: unknown; status?: number }>>(),
}))

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<ApiClientModule>()
  return {
    ...actual,
    default: {
      ...actual.default,
      get: hoisted.apiGet,
    },
  }
})

const GENERATION_KEY = "ecosystem.session.generation.v1"

function makeUser(overrides: Partial<User> & { id: string }): User {
  return {
    email: `${overrides.id}@example.invalid`,
    is_active: true,
    role: "student",
    group_id: null,
    ...overrides,
  }
}

function makeLesson(overrides: Partial<Lesson> & { id: string }): Lesson {
  return {
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:00",
    subject: "Course",
    teacher: "Instructor",
    room: "101",
    lesson_type: "lecture",
    group_id: "group-a",
    ...overrides,
  }
}

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity },
    },
  })
}

function makeFiveDayI18n(): I18nInstance {
  const inst = createInstance()
  void inst.init({
    lng: "en",
    fallbackLng: false,
    ns: ["schedule"],
    defaultNS: "schedule",
    resources: {
      en: {
        schedule: {
          weekdays: {
            order: ["mon", "tue", "wed", "thu", "fri"],
            items: {
              mon: { backend: ["monday", "Monday"], long: "Monday", short: "Mon" },
              tue: { backend: ["tuesday", "Tuesday"], long: "Tuesday", short: "Tue" },
              wed: { backend: ["wednesday", "Wednesday"], long: "Wednesday", short: "Wed" },
              thu: { backend: ["thursday", "Thursday"], long: "Thursday", short: "Thu" },
              fri: { backend: ["friday", "Friday"], long: "Friday", short: "Fri" },
            },
          },
          lessonTypes: {
            order: ["lecture"],
            items: {
              lecture: { backend: ["lecture"], label: "Lecture", color: "var(--lec)" },
            },
          },
        },
      },
    },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
    keySeparator: ".",
    initAsync: false,
  })
  return inst
}

function setSessionGeneration(nonce: string, hash: string | null = null) {
  window.localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce, hash }))
}

function createAuthOverrideValue(user: UserState, loading: boolean) {
  return {
    user,
    loading,
    pendingMfa: null,
    login: async () => null,
    logout: async () => false,
    setUser: () => undefined,
    refresh: async () => undefined,
    submitMfaChallenge: async () => false,
    requireMfa: async () => null,
    endExpiredSession: vi.fn(),
    resetEtagCache: () => undefined,
    authOperation: false,
  }
}

function clientWrapper(
  client: QueryClient,
  options?: {
    timeZone?: string | null
    i18n?: I18nInstance
    authOverride?: { user: UserState; loading: boolean }
  }
) {
  return function Wrapper({ children }: PropsWithChildren) {
    let content: ReactNode = children
    if (options?.authOverride) {
      content = (
        <AuthContext.Provider
          value={createAuthOverrideValue(options.authOverride.user, options.authOverride.loading)}
        >
          {content}
        </AuthContext.Provider>
      )
    }
    if (options && "timeZone" in options) {
      content = (
        <CampusTimezoneProvider timeZone={options.timeZone ?? null}>
          {content}
        </CampusTimezoneProvider>
      )
    }
    if (options?.i18n) {
      content = <I18nextProvider i18n={options.i18n}>{content}</I18nextProvider>
    }
    return <QueryClientProvider client={client}>{content}</QueryClientProvider>
  }
}

describe("useScheduleData — identity, session, and selection-scope behavior", () => {
  beforeEach(() => {
    hoisted.apiGet.mockReset()
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    setQueryCacheIdentity(null)
    useAuthStore.setState({ user: null, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("rejects stale anonymous updates and refreshes once a user confirms sign-in", () => {
    const client = makeClient()
    const pubGroup: ScheduleGroup = { id: "pub-1", name: "Public 1" }
    const initialLesson = makeLesson({ id: "pub-l1", group_id: "pub-1" })
    const extraLesson = makeLesson({ id: "pub-l2", group_id: "pub-1", subject: "Extra" })
    const anonKey = [...anonymousScheduleQueryKey("pub-1"), "en"] as const
    client.setQueryData(anonymousScheduleGroupsQueryKey, [pubGroup])
    client.setQueryData(anonKey, [initialLesson])
    useAuthStore.setState({ user: null, loading: false })

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.isPrivateIdentityUnavailable).toBe(false)

    act(() => result.current.setSelectedGroup("pub-1"))
    expect(result.current.selectedGroup).toBe("pub-1")

    const staleUpdate = result.current.applyScheduleUpdate
    const staleRefresh = result.current.refresh
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    act(() => {
      useAuthStore.setState({
        user: makeUser({ id: "owner-signed-in", role: "student", group_id: "pub-1" }),
        loading: false,
      })
      expect(staleUpdate((rows) => [...rows, extraLesson])).toBeUndefined()
      staleRefresh()
    })

    expect(client.getQueryData(anonKey)).toEqual([initialLesson])
    expect(invalidateSpy).not.toHaveBeenCalled()
  })

  it("rejects stale authenticated updates and refreshes after another tab rotates session generation", () => {
    setSessionGeneration("gen-a")
    acceptBrowserSessionGeneration()
    const ownerA = makeUser({ id: "owner-a", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: ownerA, loading: false })

    const client = makeClient()
    const scheduleKey = pageScheduleQueryOptions("group-a", false, "en").queryKey
    const lesson = makeLesson({ id: "l-a", group_id: "group-a" })
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(scheduleKey, [lesson])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-a")
    expect(getQueryCacheIdentity()).toBe("owner-a")

    const staleUpdate = result.current.applyScheduleUpdate
    const staleRefresh = result.current.refresh
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    setSessionGeneration("gen-b")
    expect(getQueryCacheIdentity()).toBe("owner-a")

    act(() => {
      expect(
        staleUpdate((rows) => [...rows, makeLesson({ id: "l-new", group_id: "group-a" })])
      ).toBeUndefined()
      staleRefresh()
    })

    expect(client.getQueryData(scheduleKey)).toEqual([lesson])
    expect(invalidateSpy).not.toHaveBeenCalled()
  })

  it("blocks credentialed group fetch silently when AuthContext settles signed out before the store mirror", async () => {
    vi.useFakeTimers()
    const client = makeClient()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    hoisted.apiGet.mockResolvedValue({ data: [{ id: "g-leak", name: "Leak" }], status: 200 })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { authOverride: { user: null, loading: false } }),
    })

    expect(result.current.isIdentityUnconfirmed).toBe(false)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })

    expect(hoisted.apiGet).not.toHaveBeenCalled()
    expect(result.current.error).toBeNull()
    expect(client.getQueryState(scheduleGroupsQueryOptions().queryKey)?.status).not.toBe("error")
  })

  it("does not treat a stale query cache owner as unconfirmed when no owner is confirmed and auth settled signed out", () => {
    const client = makeClient()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity("stale-owner")
    hoisted.apiGet.mockImplementation(() => new Promise(() => undefined))

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { authOverride: { user: null, loading: false } }),
    })

    expect(result.current.isIdentityUnconfirmed).toBe(false)
    expect(result.current.user).toBeNull()
  })

  it("reports identity unconfirmed and private availability across loading, placeholder, and mismatched-cache states", () => {
    const client = makeClient()
    const groups: ScheduleGroup[] = [{ id: "group-a", name: "A" }]
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)

    // Cold loading with no user yet
    useAuthStore.setState({ user: null, loading: true })
    const coldLoading = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(coldLoading.result.current.isIdentityUnconfirmed).toBe(true)
    expect(coldLoading.result.current.isPrivateIdentityUnavailable).toBe(false)
    expect(coldLoading.result.current.groups).toEqual([])
    coldLoading.unmount()

    // Non-anonymous placeholder SSR user with loading settled false in AuthContext
    const ssrStub = makeUser({ id: SSR_STUB_USER_ID, role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: ssrStub, loading: true })
    const stubView = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { authOverride: { user: ssrStub, loading: false } }),
    })
    expect(stubView.result.current.isIdentityUnconfirmed).toBe(true)
    expect(stubView.result.current.isPrivateIdentityUnavailable).toBe(true)
    expect(stubView.result.current.user).toBeNull()
    stubView.unmount()

    // Confirmed user whose query cache identity still belongs to a different owner
    const ownerA = makeUser({ id: "owner-a", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: ownerA, loading: false })
    setQueryCacheIdentity("owner-b")
    const mismatchedView = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(mismatchedView.result.current.isIdentityUnconfirmed).toBe(true)
    expect(mismatchedView.result.current.isPrivateIdentityUnavailable).toBe(false)
    expect(mismatchedView.result.current.user).toBeNull()
    expect(mismatchedView.result.current.groups).toEqual([])
    expect(mismatchedView.result.current.selectedGroup).toBeNull()
    mismatchedView.unmount()
  })

  it("hides a stale AuthContext user as soon as anonymous read mode activates", () => {
    const client = makeClient()
    const confirmedUser = makeUser({ id: "owner-stale-ctx", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: null, loading: false })
    client.setQueryData(anonymousScheduleGroupsQueryKey, [{ id: "group-a", name: "A" }])

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { authOverride: { user: confirmedUser, loading: false } }),
    })

    expect(result.current.user).toBeNull()
    expect(result.current.isPrivateIdentityUnavailable).toBe(true)
  })

  it("resets selectedGroup when signing out even if the same group exists publicly", () => {
    const client = makeClient()
    const ownerA = makeUser({ id: "owner-a", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: ownerA, loading: false })
    const groups: ScheduleGroup[] = [{ id: "group-a", name: "Group A" }]
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [])
    client.setQueryData(anonymousScheduleGroupsQueryKey, groups)

    const { result, rerender } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client),
    })
    expect(result.current.selectedGroup).toBe("group-a")
    // Step around the confirmed React 19 SyncLane bug (FINDINGS.md, useScheduleData.ts:309-312).
    rerender()

    act(() => {
      useAuthStore.setState({ user: null, loading: false })
    })

    expect(result.current.selectedGroup).toBeNull()
  })

  it("resets selectedGroup on cross-tab session rotation while user remains in store", () => {
    setSessionGeneration("gen-initial")
    acceptBrowserSessionGeneration()
    const ownerA = makeUser({ id: "owner-a", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: ownerA, loading: false })

    const client = makeClient()
    const groups: ScheduleGroup[] = [
      { id: "public-first", name: "Public First" },
      { id: "group-a", name: "Group A" },
    ]
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [])
    client.setQueryData(anonymousScheduleGroupsQueryKey, groups)
    client.setQueryData([...anonymousScheduleQueryKey("public-first"), "en"], [])
    client.setQueryData([...anonymousScheduleQueryKey("group-a"), "en"], [])

    const { result, rerender } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client),
    })
    expect(result.current.selectedGroup).toBe("group-a")
    // Step around the confirmed React 19 SyncLane bug (FINDINGS.md, useScheduleData.ts:309-312).
    rerender()

    act(() => {
      setSessionGeneration("gen-rotated")
      window.dispatchEvent(new StorageEvent("storage", { key: GENERATION_KEY }))
    })

    expect(result.current.selectedGroup).toBe("public-first")
  })

  it("resets selectedGroup as soon as AuthContext settles signed out before anonymous mode hydrates", () => {
    const client = makeClient()
    const ownerA = makeUser({ id: "owner-a", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: ownerA, loading: false })
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [])

    let authOverride: { user: UserState; loading: boolean } = { user: ownerA, loading: false }
    function DynamicWrapper({ children }: PropsWithChildren) {
      return (
        <QueryClientProvider client={client}>
          <AuthContext.Provider
            value={createAuthOverrideValue(authOverride.user, authOverride.loading)}
          >
            {children}
          </AuthContext.Provider>
        </QueryClientProvider>
      )
    }

    const { result, rerender } = renderHook(() => useScheduleData(), { wrapper: DynamicWrapper })
    expect(result.current.selectedGroup).toBe("group-a")

    act(() => {
      useAuthStore.setState({ user: null, loading: true })
      authOverride = { user: null, loading: false }
      rerender()
    })

    expect(result.current.selectedGroup).toBeNull()
  })

  it("preserves manual group selection across a transient auth-loading render for the same user", () => {
    const client = makeClient()
    const teacher = makeUser({ id: "teacher-a", role: "teacher", group_id: null })
    useAuthStore.setState({ user: teacher, loading: false })
    const groups: ScheduleGroup[] = [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ]
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-1", false, "en").queryKey, [])
    client.setQueryData(pageScheduleQueryOptions("group-2", false, "en").queryKey, [])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-1")

    act(() => result.current.setSelectedGroup("group-2"))
    expect(result.current.selectedGroup).toBe("group-2")

    act(() => {
      useAuthStore.setState({ user: null, loading: true })
    })
    expect(result.current.isIdentityUnconfirmed).toBe(true)

    act(() => {
      useAuthStore.setState({ user: teacher, loading: false })
    })
    expect(result.current.isIdentityUnconfirmed).toBe(false)
    expect(result.current.selectedGroup).toBe("group-2")
  })

  it("falls back to the default group when the selected group leaves the group list", async () => {
    const client = makeClient()
    const teacher = makeUser({ id: "teacher-a", role: "teacher", group_id: null })
    useAuthStore.setState({ user: teacher, loading: false })
    const groupsKey = scheduleGroupsQueryOptions().queryKey
    client.setQueryData(groupsKey, [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ])
    for (const id of ["group-1", "group-2", "group-3"]) {
      client.setQueryData(pageScheduleQueryOptions(id, false, "en").queryKey, [])
    }
    hoisted.apiGet.mockImplementation(() => new Promise(() => undefined))

    const committed: Array<string | null> = []
    const { result } = renderHook(
      () => {
        const value = useScheduleData()
        useLayoutEffect(() => {
          committed.push(value.selectedGroup)
        }, [value.selectedGroup])
        return value
      },
      { wrapper: clientWrapper(client) }
    )
    act(() => result.current.setSelectedGroup("group-2"))
    expect(result.current.selectedGroup).toBe("group-2")

    act(() => {
      client.setQueryData(groupsKey, [
        { id: "group-1", name: "Group 1" },
        { id: "group-3", name: "Group 3" },
      ])
    })

    await waitFor(() =>
      expect(result.current.groups.map((group) => group.id)).toEqual(["group-1", "group-3"])
    )
    expect(result.current.selectedGroup).toBe("group-1")
    expect(committed.slice(committed.indexOf("group-2"))).toEqual(["group-2", "group-1"])
  })

  it("re-selects the incoming account default group before committing a null view on account switch", () => {
    const client = makeClient()
    const ownerA = makeUser({ id: "owner-a", role: "student", group_id: "group-a" })
    const ownerB = makeUser({ id: "owner-b", role: "student", group_id: "group-b" })
    useAuthStore.setState({ user: ownerA, loading: false })
    const groups: ScheduleGroup[] = [
      { id: "group-a", name: "Group A" },
      { id: "group-b", name: "Group B" },
    ]
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [])
    hoisted.apiGet.mockImplementation(() => new Promise(() => undefined))

    const committed: Array<{ userId: string | null; group: string | null; loading: boolean }> = []
    const { result, rerender } = renderHook(
      () => {
        const value = useScheduleData()
        useLayoutEffect(() => {
          committed.push({
            userId: value.user?.id ?? null,
            group: value.selectedGroup,
            loading: value.isLoading,
          })
        }, [value.user, value.selectedGroup, value.isLoading])
        return value
      },
      { wrapper: clientWrapper(client) }
    )

    expect(result.current.selectedGroup).toBe("group-a")
    // Step around the confirmed React 19 SyncLane bug (FINDINGS.md, useScheduleData.ts:309-312).
    rerender()

    act(() => {
      useAuthStore.setState({ user: ownerB, loading: false })
    })

    expect(result.current.selectedGroup).toBe("group-b")
    expect(committed).not.toContainEqual({ userId: "owner-b", group: null, loading: false })
    expect(committed).toContainEqual({ userId: "owner-b", group: "group-b", loading: true })
  })

  it("silently discards an in-flight response invalidated on the final retry attempt", async () => {
    vi.useFakeTimers()
    const ownerA = makeUser({ id: "owner-a", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: ownerA, loading: false })
    const client = makeClient()
    const finalAttempt = deferred<{ data: ScheduleGroup[]; status: number }>()

    hoisted.apiGet
      .mockRejectedValueOnce(new Error("transient-1"))
      .mockRejectedValueOnce(new Error("transient-2"))
      .mockReturnValueOnce(finalAttempt.promise)

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(hoisted.apiGet).toHaveBeenCalledTimes(3)

    await act(async () => {
      invalidateSessionEpoch()
      finalAttempt.resolve({ data: [{ id: "stale-group", name: "Stale" }], status: 200 })
      await finalAttempt.promise
    })

    expect(client.getQueryData(scheduleGroupsQueryOptions().queryKey)).toBeUndefined()
    expect(result.current.groups).toEqual([])
    expect(result.current.error).toBeNull()
    expect(client.getQueryState(scheduleGroupsQueryOptions().queryKey)?.status).not.toBe("error")
  })

  it("rejects receipt checks, receipt invalidation, and refresh after same-tab session epoch invalidation", async () => {
    setSessionGeneration("gen-same")
    acceptBrowserSessionGeneration()
    const owner = makeUser({ id: "owner-epoch", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })

    const client = makeClient()
    const scheduleKey = pageScheduleQueryOptions("group-a", false, "en").queryKey
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(scheduleKey, [makeLesson({ id: "l-epoch", group_id: "group-a" })])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-a")

    let receipt: ScheduleUpdateReceipt | undefined
    act(() => {
      receipt = result.current.applyScheduleUpdate((rows) => rows)
    })
    expect(receipt?.isCurrent()).toBe(true)

    const staleRefresh = result.current.refresh
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    act(() => {
      invalidateSessionEpoch()
    })

    expect(receipt?.isCurrent()).toBe(false)
    await act(async () => {
      await receipt?.invalidate()
    })
    act(() => {
      staleRefresh()
    })
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})

describe("useScheduleData — parity, role selection, scope, and offline persistence", () => {
  beforeEach(() => {
    hoisted.apiGet.mockReset()
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    setQueryCacheIdentity(null)
    useAuthStore.setState({ user: null, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("uses the updated automatic campus parity when setCurrentParity receives a functional updater", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Sunday week 42 (even) in UTC; Monday week 43 (odd) in Europe/Moscow.
    vi.setSystemTime(new Date("2026-10-18T21:30:00.000Z"))

    const owner = makeUser({ id: "owner-parity", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [])

    let zone = "UTC"
    function ZoneWrapper({ children }: PropsWithChildren) {
      return (
        <QueryClientProvider client={client}>
          <CampusTimezoneProvider timeZone={zone}>{children}</CampusTimezoneProvider>
        </QueryClientProvider>
      )
    }

    const { result, rerender } = renderHook(() => useScheduleData(), { wrapper: ZoneWrapper })
    expect(result.current.currentParity).toBe("even")

    zone = "Europe/Moscow"
    rerender()
    expect(result.current.currentParity).toBe("odd")

    act(() => {
      result.current.setCurrentParity((previous) => previous)
    })
    expect(result.current.currentParity).toBe("odd")
  })

  it("ignores group_id for non-student roles when selecting the default group", () => {
    const admin = makeUser({ id: "admin-1", role: "admin", group_id: "group-2" })
    useAuthStore.setState({ user: admin, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ])
    client.setQueryData(pageScheduleQueryOptions("group-1", false, "en").queryKey, [])
    client.setQueryData(pageScheduleQueryOptions("group-2", false, "en").queryKey, [])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-1")
    expect(result.current.isOwnGroupSelected).toBe(false)
  })

  it("calls the own schedule settled only when the server's last answer is shown", async () => {
    const student = makeUser({ id: "student-settled", role: "student", group_id: "group-1" })
    useAuthStore.setState({ user: student, loading: false })
    const client = makeClient()
    const groups = [
      { id: "group-1", name: "Group 1" },
      { id: "group-2", name: "Group 2" },
    ]
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
    client.setQueryData(pageScheduleQueryOptions("group-1", false, "en").queryKey, [])
    client.setQueryData(pageScheduleQueryOptions("group-2", false, "en").queryKey, [])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    await waitFor(() => expect(result.current.isOwnScheduleSettled).toBe(true))

    // The lessons search shows a teacher are read again as well.
    const ownLessons = ["schedule", "own-lessons", "teacher-1", "en"]
    client.setQueryData(ownLessons, [])

    const response = deferred<{ data: unknown }>()
    hoisted.apiGet.mockImplementation((url) =>
      url === "/groups" ? Promise.resolve({ data: groups }) : response.promise
    )
    act(() => {
      result.current.refresh()
    })
    expect(client.getQueryState(ownLessons)?.isInvalidated).toBe(true)
    await waitFor(() => expect(result.current.isOwnScheduleSettled).toBe(false))
    await act(async () => {
      response.resolve({ data: [] })
    })
    await waitFor(() => expect(result.current.isOwnScheduleSettled).toBe(true))

    hoisted.apiGet.mockRejectedValue(new Error("unavailable"))
    act(() => {
      result.current.refresh()
    })
    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.isOwnScheduleSettled).toBe(false)

    act(() => {
      result.current.setSelectedGroup("group-2")
    })
    expect(result.current.isOwnScheduleSettled).toBe(false)
  })

  it("tracks exact schedule query hashes even when a longer prefix-matching key is cached first", async () => {
    const owner = makeUser({ id: "owner-exact", role: "student", group_id: "group-1" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    const scheduleKey = pageScheduleQueryOptions("group-1", false, "en").queryKey
    const initialLesson = makeLesson({ id: "l-1", group_id: "group-1", subject: "Initial" })
    const updatedLesson = makeLesson({ id: "l-1", group_id: "group-1", subject: "Authoritative" })

    client.setQueryData([...scheduleKey, "extra-suffix"], "prefix-collision")
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-1", name: "G1" }])
    client.setQueryData(scheduleKey, [initialLesson])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-1")

    let receipt: ScheduleUpdateReceipt | undefined
    act(() => {
      receipt = result.current.applyScheduleUpdate((rows) =>
        rows.map((row) => ({ ...row, subject: "Optimistic" }))
      )
    })
    expect(receipt?.isCurrent()).toBe(true)

    await act(async () => {
      await client.fetchQuery({
        ...pageScheduleQueryOptions("group-1", false, "en"),
        staleTime: 0,
        queryFn: async () => [updatedLesson],
      })
    })
    expect(receipt?.isCurrent()).toBe(false)
  })

  it("keeps optimistic receipts current when an unrelated query succeeds", async () => {
    const owner = makeUser({ id: "owner-unrelated", role: "student", group_id: "group-1" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    const initialLesson = makeLesson({ id: "l-1", group_id: "group-1" })
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-1", name: "G1" }])
    client.setQueryData(pageScheduleQueryOptions("group-1", false, "en").queryKey, [initialLesson])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-1")

    let receipt: ScheduleUpdateReceipt | undefined
    act(() => {
      receipt = result.current.applyScheduleUpdate((rows) => rows)
    })
    expect(receipt?.isCurrent()).toBe(true)

    await act(async () => {
      await client.fetchQuery({
        queryKey: ["unrelated", "query"],
        queryFn: async () => "ok",
      })
    })
    expect(receipt?.isCurrent()).toBe(true)
  })

  it("rejects updates and refreshes during layout before the schedule scope activates", () => {
    const owner = makeUser({ id: "owner-layout", role: "student", group_id: "group-1" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    const initialLesson = makeLesson({ id: "l-1", group_id: "group-1" })
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-1", name: "G1" }])
    client.setQueryData(pageScheduleQueryOptions("group-1", false, "en").queryKey, [initialLesson])
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    const layoutReceipts: Array<ScheduleUpdateReceipt | undefined> = []
    const { result } = renderHook(
      () => {
        const value = useScheduleData()
        useLayoutEffect(() => {
          if (value.selectedGroup === "group-1" && layoutReceipts.length === 0) {
            layoutReceipts.push(value.applyScheduleUpdate((rows) => rows))
            value.refresh()
          }
        }, [value])
        return value
      },
      { wrapper: clientWrapper(client) }
    )

    expect(layoutReceipts).toEqual([undefined])
    expect(invalidateSpy).not.toHaveBeenCalled()

    let postMountReceipt: ScheduleUpdateReceipt | undefined
    act(() => {
      postMountReceipt = result.current.applyScheduleUpdate((rows) => rows)
    })
    expect(postMountReceipt?.isCurrent()).toBe(true)
  })

  it("blocks stale applyScheduleUpdate after identity changes even when scheduleQueryScope is unresolved", () => {
    const groupId = "group-unresolved"
    const ownerA = makeUser({ id: "owner-a", role: "student", group_id: groupId })
    const ownerB = makeUser({ id: "owner-b", role: "student", group_id: groupId })
    useAuthStore.setState({ user: ownerA, loading: false })

    const client = makeClient()
    const scheduleKey = pageScheduleQueryOptions(groupId, false, "en").queryKey
    const lesson = makeLesson({ id: "l-unresolved", group_id: groupId })
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: groupId, name: "G" }])
    client.setQueryDefaults(scheduleKey, { initialData: [lesson] })

    const cache = client.getQueryCache()
    const queryHash = client.defaultQueryOptions(
      pageScheduleQueryOptions(groupId, false, "en")
    ).queryHash
    const unsubscribe = cache.subscribe((event) => {
      if (event.type === "added" && event.query.queryHash === queryHash) {
        cache.remove(event.query)
        unsubscribe()
      }
    })

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe(groupId)
    const staleUpdate = result.current.applyScheduleUpdate

    act(() => {
      useAuthStore.setState({ user: ownerB, loading: false })
      expect(
        staleUpdate((rows) => [...rows, makeLesson({ id: "l-blocked", group_id: groupId })])
      ).toBeUndefined()
    })

    expect(client.getQueryData(scheduleKey)).toEqual([lesson])
  })

  it("ignores a stale refresh callback after switching groups while the user identity stays current", () => {
    const teacher = makeUser({ id: "teacher-refresh", role: "teacher" })
    useAuthStore.setState({ user: teacher, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [
      { id: "group-a", name: "A" },
      { id: "group-b", name: "B" },
    ])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [])
    client.setQueryData(pageScheduleQueryOptions("group-b", false, "en").queryKey, [])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-a")
    const staleRefresh = result.current.refresh

    act(() => result.current.setSelectedGroup("group-b"))
    expect(result.current.selectedGroup).toBe("group-b")

    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    act(() => staleRefresh())
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})

describe("useScheduleData — today boundaries, parity conflicts, and calendar days", () => {
  beforeEach(() => {
    hoisted.apiGet.mockReset()
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    setQueryCacheIdentity(null)
    useAuthStore.setState({ user: null, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("treats Saturday as out of range when the configured week has only five weekdays", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // 2026-08-15 is Saturday -> todayIdx === 5 === weekdayBackend.length
    vi.setSystemTime(new Date("2026-08-15T12:00:00.000Z"))

    const owner = makeUser({ id: "owner-5day", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [
      makeLesson({ id: "fri", weekday: "friday" }),
    ])

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { timeZone: "UTC", i18n: makeFiveDayI18n() }),
    })

    expect(result.current.selectedGroup).toBe("group-a")
    expect(result.current.todayIdx).toBe(5)
    expect(result.current.hasToday).toBe(false)
    expect(result.current.todayLessons).toEqual([])
  })

  it("returns no todayLessons on Sunday even when Saturday lessons exist in the schedule", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // 2026-08-09 is Sunday -> todayIdx === -1; weekdayBackend.at(-1) would wrap to Saturday.
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))

    const owner = makeUser({ id: "owner-sunday", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [
      makeLesson({ id: "sat-lesson", weekday: "saturday" }),
    ])

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { timeZone: "UTC" }),
    })

    expect(result.current.selectedGroup).toBe("group-a")
    expect(result.current.todayIdx).toBe(-1)
    expect(result.current.hasToday).toBe(false)
    expect(result.current.todayLessons).toEqual([])
  })

  it("detects per-week conflicts accurately when automatic parity is unknown", () => {
    const owner = makeUser({ id: "owner-conflicts-null", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [
      makeLesson({ id: "both-1", weekday: "monday", parity: "both" }),
      makeLesson({ id: "both-2", weekday: "monday", parity: "both" }),
      makeLesson({ id: "odd-1", weekday: "tuesday", parity: "odd" }),
      makeLesson({ id: "odd-2", weekday: "tuesday", parity: "odd" }),
      makeLesson({ id: "odd-only", weekday: "wednesday", parity: "odd" }),
      makeLesson({ id: "even-only", weekday: "wednesday", parity: "even" }),
      makeLesson({ id: "both-thu", weekday: "thursday", parity: "both" }),
      makeLesson({ id: "even-thu", weekday: "thursday", parity: "even" }),
      makeLesson({ id: "both-fri", weekday: "friday", parity: "both" }),
      {
        id: "unknown-parity",
        group_id: "group-a",
        weekday: "friday",
        start_time: "09:00",
        end_time: "10:00",
        parity: null,
      },
    ])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-a")

    expect(result.current.currentParity).toBeNull()
    expect([...result.current.conflictedIds].sort()).toEqual([
      "both-1",
      "both-2",
      "both-thu",
      "even-thu",
      "odd-1",
      "odd-2",
    ])
  })

  it("scopes conflict detection to the active parity and recomputes when parity changes", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday in week 43 (odd) in Europe/Moscow.
    vi.setSystemTime(new Date("2026-10-18T21:30:00.000Z"))

    const owner = makeUser({ id: "owner-conflicts-parity", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [
      makeLesson({ id: "even-1", weekday: "monday", parity: "even" }),
      makeLesson({ id: "even-2", weekday: "monday", parity: "even" }),
    ])

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { timeZone: "Europe/Moscow" }),
    })

    expect(result.current.selectedGroup).toBe("group-a")
    expect(result.current.currentParity).toBe("odd")
    expect([...result.current.conflictedIds]).toEqual([])

    act(() => result.current.setCurrentParity("even"))
    expect(result.current.currentParity).toBe("even")
    expect([...result.current.conflictedIds].sort()).toEqual(["even-1", "even-2"])
  })

  it("includes lessons on the final day of a 30-day month and ignores undefined weekdays", () => {
    const owner = makeUser({ id: "owner-month-days", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [
      makeLesson({ id: "thu-lesson", weekday: "thursday", parity: "both" }),
      {
        id: "undefined-weekday",
        group_id: "group-a",
        weekday: undefined,
        start_time: "11:00",
        end_time: "12:00",
        parity: "both",
      },
    ])

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-a")

    // April 2026 has 30 days and its Thursdays are the 2nd, 9th, 16th, 23rd, and 30th.
    const aprilDays = [...result.current.lessonDaysForMonth(new Date(2026, 3, 1))].sort(
      (a, b) => a - b
    )
    expect(aprilDays).toEqual([2, 9, 16, 23, 30])
  })

  it("treats an invalid campus timezone the same as a missing timezone for parity and month days", () => {
    const owner = makeUser({ id: "owner-invalid-tz", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [
      makeLesson({ id: "mon-odd", weekday: "monday", parity: "odd" }),
      makeLesson({ id: "tue-even", weekday: "tuesday", parity: "even" }),
    ])
    const april = new Date(2026, 3, 1)

    const missingZone = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { timeZone: null }),
    })
    const missingZoneDays = [...missingZone.result.current.lessonDaysForMonth(april)].sort(
      (a, b) => a - b
    )
    missingZone.unmount()

    const invalidZone = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, { timeZone: "Invalid/Zone" }),
    })
    const invalidZoneDays = [...invalidZone.result.current.lessonDaysForMonth(april)].sort(
      (a, b) => a - b
    )

    expect(invalidZone.result.current.currentParity).toBeNull()
    expect(missingZoneDays).toEqual([6, 7, 13, 14, 20, 21, 27, 28])
    expect(invalidZoneDays).toEqual(missingZoneDays)
  })

  it("does not select a group from the pre-hydration passive effect before hydration completes", async () => {
    const teacher = makeUser({ id: "teacher-hydrate", role: "teacher" })
    useAuthStore.setState({ user: teacher, loading: false })
    const client = makeClient()
    const initialGroups: ScheduleGroup[] = [
      { id: "group-a", name: "Group A" },
      { id: "group-b", name: "Group B" },
    ]
    const reorderedGroups: ScheduleGroup[] = [
      { id: "group-b", name: "Group B" },
      { id: "group-a", name: "Group A" },
    ]
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, initialGroups)
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [])
    client.setQueryData(pageScheduleQueryOptions("group-b", false, "en").queryKey, [])

    function HydrationProbe() {
      const { selectedGroup } = useScheduleData()
      useEffect(() => {
        client.setQueryData(scheduleGroupsQueryOptions().queryKey, reorderedGroups)
      }, [])
      return <div>{selectedGroup ?? "none"}</div>
    }

    // Mirror AuthProvider's synchronous SSR/hydration context so defaultGroup is
    // already resolved during the pre-hydration render pass.
    const authValue = createAuthOverrideValue(teacher, false)
    const tree = (
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={authValue}>
          <HydrationProbe />
        </AuthContext.Provider>
      </QueryClientProvider>
    )

    const html = renderToString(tree)
    expect(html).toContain(">none<")

    const holder = document.createElement("div")
    holder.innerHTML = html
    document.body.append(holder)
    const errors: unknown[] = []
    let root: ReturnType<typeof hydrateRoot> | undefined
    try {
      await act(async () => {
        root = hydrateRoot(holder, tree, {
          onRecoverableError: (error) => errors.push(error),
        })
      })
      expect(errors).toEqual([])
      expect(holder.textContent).toBe("group-b")
    } finally {
      await act(async () => {
        root?.unmount()
      })
      holder.remove()
    }
  })
})

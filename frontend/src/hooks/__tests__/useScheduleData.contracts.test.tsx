import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import type * as ApiClientModule from "@/api/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { setQueryCacheIdentity } from "@/app/queryClient"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { useScheduleData } from "@/hooks/useScheduleData"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClientModule>()
  return {
    ...actual,
    default: {
      ...actual.default,
      get: vi.fn(() => new Promise(() => undefined)),
    },
  }
})

const student: User = {
  id: "student-parity-contracts",
  email: "student-parity-contracts@example.invalid",
  is_active: true,
  role: "student",
  group_id: "group-a",
}

function createWrapper(client: QueryClient) {
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={client}>
        <CampusTimezoneProvider timeZone={null}>{children}</CampusTimezoneProvider>
      </QueryClientProvider>
    )
  }
}

describe("useScheduleData parity contracts", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Local Monday 2026-06-15 is ISO week 25 (odd); 2026-06-22 is ISO week 26 (even).
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0))
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => undefined))
    )
    window.localStorage.clear()
    useScheduleUIStore.getState().resetPreferences()
    acceptBrowserSessionGeneration()
    setQueryCacheIdentity(null)
    useAuthStore.setState({ user: student, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useScheduleUIStore.getState().resetPreferences()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function seedClient() {
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
    client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: "group-a", name: "A" }])
    client.setQueryData(pageScheduleQueryOptions("group-a", false, "en").queryKey, [])
    return client
  }

  it("seeds a functional setCurrentParity updater with odd when zone and choice are unset", () => {
    const client = seedClient()
    const { result } = renderHook(() => useScheduleData(), { wrapper: createWrapper(client) })
    const observed: Array<"odd" | "even"> = []

    expect(result.current.currentParity).toBeNull()
    act(() => {
      result.current.setCurrentParity((previous) => {
        observed.push(previous)
        return previous === "odd" ? "even" : "odd"
      })
    })

    expect(observed).toEqual(["odd"])
    expect(result.current.currentParity).toBe("even")
  })

  it("scopes showDateParity to its week without a zone and seeds updaters", () => {
    const client = seedClient()
    const { result } = renderHook(() => useScheduleData(), { wrapper: createWrapper(client) })
    const observed: Array<"odd" | "even"> = []

    act(() => {
      useScheduleUIStore.getState().setWeekOffset(1)
      result.current.showDateParity(new Date(2026, 5, 22))
    })
    expect(result.current.currentParity).toBe("even")

    act(() => useScheduleUIStore.getState().setWeekOffset(0))
    expect(result.current.currentParity).toBeNull()

    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(result.current.currentParity).toBe("even")

    act(() => {
      result.current.setCurrentParity((previous) => {
        observed.push(previous)
        return previous === "even" ? "odd" : "even"
      })
    })
    expect(observed).toEqual(["even"])
    expect(result.current.currentParity).toBe("odd")

    act(() => useScheduleUIStore.getState().setWeekOffset(0))
    expect(result.current.currentParity).toBe("odd")
  })
})

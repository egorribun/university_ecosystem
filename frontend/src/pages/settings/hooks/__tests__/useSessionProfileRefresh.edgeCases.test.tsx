// Behavioral mutation tests for useSessionProfileRefresh.ts.
import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { currentUserQueryKey } from "@/hooks/auth/useProfileSync"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  user: null as User | null,
  setUser: vi.fn(),
  fetchCurrentUser: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, setUser: mocks.setUser }),
}))

vi.mock("@/hooks/auth/useProfileSync", () => ({
  currentUserQueryKey: ["users", "me"],
  fetchCurrentUser: (options: { signal?: AbortSignal }) => mocks.fetchCurrentUser(options),
}))

import { useSessionProfileRefresh } from "../useSessionProfileRefresh"

const makeUser = (overrides: Partial<User> = {}): User => ({
  id: "user-1",
  email: "user@example.test",
  is_active: true,
  email_verified_at: null,
  ...overrides,
})

type ObservedResult<T> = { ok: true; value: T } | { ok: false; error: unknown }

const observe = <T,>(promise: Promise<T>): Promise<ObservedResult<T>> =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error })
  )

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe("useSessionProfileRefresh edge cases", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.user = makeUser()
    mocks.setUser = vi.fn()
    mocks.fetchCurrentUser.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("rejects with the obsolete operation message when the session guard expires as the fetch begins", async () => {
    const queryCache = new QueryCache()
    let sessionCurrent = true
    const unsubscribe = queryCache.subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "fetch" &&
        event.query.queryKey[0] === "users" &&
        event.query.queryKey[1] === "me"
      ) {
        sessionCurrent = false
      }
    })
    const queryClient = new QueryClient({ queryCache })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(() => useSessionProfileRefresh(), { wrapper })

    try {
      let outcome!: ObservedResult<User | null>
      await act(async () => {
        outcome = await observe(result.current(() => sessionCurrent))
      })

      expect(outcome.ok).toBe(false)
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(DOMException)
        expect((outcome.error as DOMException).name).toBe("AbortError")
        expect((outcome.error as DOMException).message).toBe("Obsolete profile operation")
      }
      expect(mocks.fetchCurrentUser).not.toHaveBeenCalled()
      expect(mocks.setUser).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      unmount()
      queryClient.clear()
    }
  })

  it("rejects with the obsolete response message when a foreign-account profile arrives", async () => {
    const queryClient = new QueryClient()
    mocks.fetchCurrentUser.mockResolvedValueOnce(makeUser({ id: "user-2" }))
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(() => useSessionProfileRefresh(), { wrapper })

    try {
      let outcome!: ObservedResult<User | null>
      await act(async () => {
        outcome = await observe(result.current(() => true))
      })

      expect(outcome.ok).toBe(false)
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(DOMException)
        expect((outcome.error as DOMException).name).toBe("AbortError")
        expect((outcome.error as DOMException).message).toBe("Obsolete profile response")
      }
      expect(mocks.setUser).not.toHaveBeenCalled()
      expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()
    } finally {
      unmount()
      queryClient.clear()
    }
  })

  it("returns null without throwing when a deduplicated fetch on the shared query key resolves to null", async () => {
    const queryClient = new QueryClient()
    const externalNull = deferred<User | null>()
    let externalFetchStarted = false
    const realCancelQueries = queryClient.cancelQueries.bind(queryClient)
    vi.spyOn(queryClient, "cancelQueries").mockImplementationOnce(async (filters, options) => {
      await realCancelQueries(filters, options)
      void queryClient.fetchQuery<User | null>({
        queryKey: currentUserQueryKey,
        queryFn: () => {
          externalFetchStarted = true
          return externalNull.promise
        },
        staleTime: 0,
      })
    })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(() => useSessionProfileRefresh(), { wrapper })

    try {
      let pending!: Promise<ObservedResult<User | null>>
      act(() => {
        pending = observe(result.current(() => true))
      })
      await waitFor(() => expect(externalFetchStarted).toBe(true))
      await act(async () => {})

      let outcome!: ObservedResult<User | null>
      await act(async () => {
        externalNull.resolve(null)
        outcome = await pending
      })

      expect(outcome).toEqual({ ok: true, value: null })
      expect(mocks.fetchCurrentUser).not.toHaveBeenCalled()
      expect(mocks.setUser).not.toHaveBeenCalled()
    } finally {
      externalNull.resolve(null)
      unmount()
      queryClient.clear()
    }
  })

  it("keeps a third caller serialized behind the second caller after the first caller finishes", async () => {
    const queryClient = new QueryClient()
    const firstResponse = deferred<User>()
    const secondResponse = deferred<User>()
    const thirdResponse = deferred<User>()
    const firstProfile = makeUser({ email_verified_at: "2026-10-11T12:01:00Z" })
    const secondProfile = makeUser({ email_verified_at: "2026-10-11T12:02:00Z" })
    const thirdProfile = makeUser({ email_verified_at: "2026-10-11T12:03:00Z" })
    let secondSignal: AbortSignal | undefined

    mocks.fetchCurrentUser
      .mockImplementationOnce(() => firstResponse.promise)
      .mockImplementationOnce((options: { signal?: AbortSignal }) => {
        secondSignal = options.signal
        return secondResponse.promise
      })
      .mockImplementationOnce(() => thirdResponse.promise)

    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(
      () =>
        [
          useSessionProfileRefresh(),
          useSessionProfileRefresh(),
          useSessionProfileRefresh(),
        ] as const,
      { wrapper }
    )

    try {
      let firstOutcome!: Promise<ObservedResult<User | null>>
      act(() => {
        firstOutcome = observe(result.current[0](() => true))
      })
      await waitFor(() => expect(mocks.fetchCurrentUser).toHaveBeenCalledTimes(1))

      let secondOutcome!: Promise<ObservedResult<User | null>>
      act(() => {
        secondOutcome = observe(result.current[1](() => true))
      })
      expect(mocks.fetchCurrentUser).toHaveBeenCalledTimes(1)

      let firstSettled!: ObservedResult<User | null>
      await act(async () => {
        firstResponse.resolve(firstProfile)
        firstSettled = await firstOutcome
      })
      expect(firstSettled).toEqual({ ok: true, value: firstProfile })
      await waitFor(() => expect(mocks.fetchCurrentUser).toHaveBeenCalledTimes(2))

      let thirdOutcome!: Promise<ObservedResult<User | null>>
      await act(async () => {
        thirdOutcome = observe(result.current[2](() => true))
      })
      expect(secondSignal?.aborted).toBe(false)
      expect(mocks.fetchCurrentUser).toHaveBeenCalledTimes(2)

      let secondSettled!: ObservedResult<User | null>
      await act(async () => {
        secondResponse.resolve(secondProfile)
        secondSettled = await secondOutcome
      })
      expect(secondSettled).toEqual({ ok: true, value: secondProfile })
      expect(secondSignal?.aborted).toBe(false)
      await waitFor(() => expect(mocks.fetchCurrentUser).toHaveBeenCalledTimes(3))

      let thirdSettled!: ObservedResult<User | null>
      await act(async () => {
        thirdResponse.resolve(thirdProfile)
        thirdSettled = await thirdOutcome
      })
      expect(thirdSettled).toEqual({ ok: true, value: thirdProfile })
      expect(mocks.setUser).toHaveBeenNthCalledWith(1, firstProfile)
      expect(mocks.setUser).toHaveBeenNthCalledWith(2, secondProfile)
      expect(mocks.setUser).toHaveBeenNthCalledWith(3, thirdProfile)
    } finally {
      firstResponse.resolve(firstProfile)
      secondResponse.resolve(secondProfile)
      thirdResponse.resolve(thirdProfile)
      unmount()
      queryClient.clear()
    }
  })

  it("adopts the updated userId and setUser callback after the signed-in account changes", async () => {
    const queryClient = new QueryClient()
    const firstSetUser = vi.fn()
    const secondSetUser = vi.fn()
    mocks.user = makeUser({ id: "user-1" })
    mocks.setUser = firstSetUser

    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, rerender, unmount } = renderHook(() => useSessionProfileRefresh(), { wrapper })

    try {
      const updatedSecondAccount = makeUser({
        id: "user-2",
        email: "second@example.test",
        email_verified_at: "2026-10-12T08:00:00Z",
      })
      mocks.user = makeUser({ id: "user-2", email: "second@example.test" })
      mocks.setUser = secondSetUser
      mocks.fetchCurrentUser.mockResolvedValueOnce(updatedSecondAccount)
      rerender()

      let outcome!: ObservedResult<User | null>
      await act(async () => {
        outcome = await observe(result.current(() => true))
      })

      expect(outcome).toEqual({ ok: true, value: updatedSecondAccount })
      expect(firstSetUser).not.toHaveBeenCalled()
      expect(secondSetUser).toHaveBeenCalledWith(updatedSecondAccount)
    } finally {
      unmount()
      queryClient.clear()
    }
  })
})

import { createElement, type ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { act, renderHook, waitFor } from "@testing-library/react"
import {
  CancelledError,
  onlineManager,
  QueryClient,
  QueryObserver,
  type QueryKey,
} from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  AuthBootstrapContext,
  CommittedAuthBootstrapContext,
  useAuthBootstrapPending,
  useAuthBootstrapQueryGate,
  type CommittedAuthBootstrap,
} from "../AuthBootstrapContext"
import { deferred } from "@/tests/helpers/testHarness"

function createTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: Infinity,
      },
    },
  })
}

describe("AuthBootstrapContext and useAuthBootstrapQueryGate", () => {
  beforeEach(() => {
    onlineManager.setOnline(true)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    onlineManager.setOnline(true)
  })

  it("uses an online server snapshot during SSR even if the host onlineManager is offline", () => {
    onlineManager.setOnline(false)
    const client = createTestClient()
    const queryKey = ["ssr-items"] as const

    function SsrGateProbe() {
      const pending = useAuthBootstrapPending()
      const { blocked } = useAuthBootstrapQueryGate(client, queryKey)
      return createElement("output", null, `${String(pending)}:${String(blocked)}`)
    }

    const pendingMarkup = renderToString(
      createElement(AuthBootstrapContext.Provider, { value: true }, createElement(SsrGateProbe))
    )
    const settledMarkup = renderToString(createElement(SsrGateProbe))

    expect(pendingMarkup).toContain("true:true")
    expect(settledMarkup).toContain("false:false")
    client.clear()
  })

  it("updates blocked state across offline/online transitions and does not invalidate on disconnect", async () => {
    const client = createTestClient()
    const queryKey = ["items"] as const

    const observer = new QueryObserver(client, {
      queryKey,
      queryFn: async () => ["loaded"],
      staleTime: 0,
      refetchOnReconnect: true,
    })
    const unsubscribe = observer.subscribe(() => undefined)

    try {
      await waitFor(() => expect(client.getQueryState(queryKey)?.status).toBe("success"))
      expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)

      const { result, unmount } = renderHook(() => useAuthBootstrapQueryGate(client, queryKey), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(AuthBootstrapContext.Provider, { value: true }, children),
      })

      expect(result.current.blocked).toBe(true)

      act(() => {
        onlineManager.setOnline(false)
      })

      expect(result.current.blocked).toBe(false)
      expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)

      act(() => {
        onlineManager.setOnline(true)
      })

      expect(result.current.blocked).toBe(true)
      expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true)

      unmount()
    } finally {
      unsubscribe()
      client.clear()
    }
  })

  it("checks reconnect policy only on the exact query key rather than a prefix-matching child query", async () => {
    const client = createTestClient()
    const parentKey = ["items"] as const
    const childKey = ["items", "child"] as const

    // Insert the prefix-matching child query first so an inexact cache lookup would match it first.
    const childObserver = new QueryObserver(client, {
      queryKey: childKey,
      queryFn: async () => ["child"],
      staleTime: 0,
      refetchOnReconnect: true,
    })
    const unsubscribeChild = childObserver.subscribe(() => undefined)

    const parentObserver = new QueryObserver(client, {
      queryKey: parentKey,
      queryFn: async () => ["parent"],
      staleTime: 0,
      refetchOnReconnect: false,
    })
    const unsubscribeParent = parentObserver.subscribe(() => undefined)

    try {
      await waitFor(() => {
        expect(client.getQueryState(childKey)?.status).toBe("success")
        expect(client.getQueryState(parentKey)?.status).toBe("success")
      })

      onlineManager.setOnline(false)

      const { unmount } = renderHook(() => useAuthBootstrapQueryGate(client, parentKey), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(AuthBootstrapContext.Provider, { value: true }, children),
      })

      act(() => {
        onlineManager.setOnline(true)
      })

      expect(client.getQueryState(parentKey)?.isInvalidated).toBe(false)
      expect(client.getQueryState(childKey)?.isInvalidated).toBe(false)

      unmount()
    } finally {
      unsubscribeParent()
      unsubscribeChild()
      client.clear()
    }
  })

  it("invalidates on reconnect when any observer opts into reconnect refetch, leaving child keys intact", async () => {
    const client = createTestClient()
    const parentKey = ["items"] as const
    const childKey = ["items", "child"] as const

    const optOutObserver = new QueryObserver(client, {
      queryKey: parentKey,
      queryFn: async () => ["parent"],
      staleTime: 0,
      refetchOnReconnect: false,
    })
    const optInObserver = new QueryObserver(client, {
      queryKey: parentKey,
      queryFn: async () => ["parent"],
      staleTime: 0,
      refetchOnReconnect: true,
    })
    const unsubOptOut = optOutObserver.subscribe(() => undefined)
    const unsubOptIn = optInObserver.subscribe(() => undefined)
    client.setQueryData(childKey, ["child"])

    try {
      await waitFor(() => expect(client.getQueryState(parentKey)?.status).toBe("success"))
      expect(client.getQueryState(parentKey)?.isInvalidated).toBe(false)
      expect(client.getQueryState(childKey)?.isInvalidated).toBe(false)

      onlineManager.setOnline(false)

      const { unmount } = renderHook(() => useAuthBootstrapQueryGate(client, parentKey), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(AuthBootstrapContext.Provider, { value: true }, children),
      })

      act(() => {
        onlineManager.setOnline(true)
      })

      expect(client.getQueryState(parentKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(childKey)?.isInvalidated).toBe(false)

      unmount()
    } finally {
      unsubOptIn()
      unsubOptOut()
      client.clear()
    }
  })

  it("does not invalidate a cached query with zero observers on reconnect", () => {
    const client = createTestClient()
    const queryKey = ["items"] as const
    client.setQueryData(queryKey, ["cached"])
    onlineManager.setOnline(false)

    const { unmount } = renderHook(() => useAuthBootstrapQueryGate(client, queryKey), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(AuthBootstrapContext.Provider, { value: true }, children),
    })

    act(() => {
      onlineManager.setOnline(true)
    })

    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)

    unmount()
    client.clear()
  })

  it("treats cancelIfBlocked as a no-op when window is undefined", () => {
    const client = createTestClient()
    const queryKey = ["items"] as const
    client.setQueryData(queryKey, ["cached"])

    const { result, unmount } = renderHook(() => useAuthBootstrapQueryGate(client, queryKey), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(AuthBootstrapContext.Provider, { value: true }, children),
    })

    const { cancelIfBlocked } = result.current
    vi.stubGlobal("window", undefined)
    try {
      expect(() => cancelIfBlocked()).not.toThrow()
    } finally {
      vi.unstubAllGlobals()
    }

    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)

    unmount()
    client.clear()
  })

  it("cancels only the exact in-flight query and throws a reverting CancelledError", async () => {
    const client = createTestClient()
    const targetKey = ["items"] as const
    const childKey = ["items", "child"] as const
    const unrelatedKey = ["other"] as const

    const targetDeferred = deferred<string[]>()
    const childDeferred = deferred<string[]>()
    const unrelatedDeferred = deferred<string[]>()
    let targetSignal: AbortSignal | undefined
    let childSignal: AbortSignal | undefined
    let unrelatedSignal: AbortSignal | undefined

    const targetFetch = client
      .fetchQuery({
        queryKey: targetKey,
        queryFn: ({ signal }) => {
          targetSignal = signal
          return targetDeferred.promise
        },
      })
      .catch(() => undefined)

    const childFetch = client
      .fetchQuery({
        queryKey: childKey,
        queryFn: ({ signal }) => {
          childSignal = signal
          return childDeferred.promise
        },
      })
      .catch(() => undefined)

    const unrelatedFetch = client
      .fetchQuery({
        queryKey: unrelatedKey,
        queryFn: ({ signal }) => {
          unrelatedSignal = signal
          return unrelatedDeferred.promise
        },
      })
      .catch(() => undefined)

    await waitFor(() => {
      expect(targetSignal).toBeDefined()
      expect(childSignal).toBeDefined()
      expect(unrelatedSignal).toBeDefined()
    })

    const { result, unmount } = renderHook(() => useAuthBootstrapQueryGate(client, targetKey), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(AuthBootstrapContext.Provider, { value: true }, children),
    })

    let caught: unknown
    try {
      result.current.cancelIfBlocked()
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(CancelledError)
    if (!(caught instanceof CancelledError)) {
      throw new Error("Expected cancelIfBlocked to throw CancelledError")
    }
    expect(caught.revert).toBe(true)

    expect(targetSignal?.aborted).toBe(true)
    expect(childSignal?.aborted).toBe(false)
    expect(unrelatedSignal?.aborted).toBe(false)

    targetDeferred.resolve(["target"])
    childDeferred.resolve(["child"])
    unrelatedDeferred.resolve(["other"])
    await Promise.all([targetFetch, childFetch, unrelatedFetch])

    unmount()
    client.clear()
  })

  it("invalidates only the exact key without triggering an active refetch when cancelIfBlocked runs", async () => {
    const client = createTestClient()
    const targetKey = ["items"] as const
    const childKey = ["items", "child"] as const
    const unrelatedKey = ["other"] as const
    const targetQueryFn = vi.fn(async () => ["target"])

    const observer = new QueryObserver(client, {
      queryKey: targetKey,
      queryFn: targetQueryFn,
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    client.setQueryData(childKey, ["child"])
    client.setQueryData(unrelatedKey, ["other"])

    try {
      await waitFor(() => expect(targetQueryFn).toHaveBeenCalledTimes(1))
      expect(client.getQueryState(targetKey)?.isInvalidated).toBe(false)
      expect(client.getQueryState(childKey)?.isInvalidated).toBe(false)
      expect(client.getQueryState(unrelatedKey)?.isInvalidated).toBe(false)

      const { result, unmount } = renderHook(() => useAuthBootstrapQueryGate(client, targetKey), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(AuthBootstrapContext.Provider, { value: true }, children),
      })

      expect(() => result.current.cancelIfBlocked()).toThrow(CancelledError)

      expect(client.getQueryState(targetKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(childKey)?.isInvalidated).toBe(false)
      expect(client.getQueryState(unrelatedKey)?.isInvalidated).toBe(false)
      expect(targetQueryFn).toHaveBeenCalledTimes(1)

      unmount()
    } finally {
      unsubscribe()
      client.clear()
    }
  })

  it("marks the requested query stale even when a child query entered the cache first", () => {
    const client = createTestClient()
    const parentKey: QueryKey = ["items"]
    const childKey: QueryKey = ["items", "child"]
    client.setQueryData(childKey, ["child"])
    client.setQueryData(parentKey, ["parent"])

    const { result, unmount } = renderHook(() => useAuthBootstrapQueryGate(client, parentKey), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(AuthBootstrapContext.Provider, { value: true }, children),
    })

    expect(() => result.current.cancelIfBlocked()).toThrow(CancelledError)
    expect(client.getQueryState(parentKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(childKey)?.isInvalidated).toBe(false)

    unmount()
    client.clear()
  })

  it("updates cancelIfBlocked when client, committed ref, or queryKey changes", () => {
    const clientA = createTestClient()
    const clientB = createTestClient()
    const keyA: QueryKey = ["alpha"]
    const keyB: QueryKey = ["beta"]
    const committedA: { current: CommittedAuthBootstrap } = {
      current: { pending: true, active: true },
    }
    const committedB: { current: CommittedAuthBootstrap } = {
      current: { pending: true, active: true },
    }

    clientA.setQueryData(keyA, ["a"])
    clientA.setQueryData(keyB, ["b"])
    clientB.setQueryData(keyA, ["a"])
    clientB.setQueryData(keyB, ["b"])

    let activeCommitted = committedA

    const { result, rerender, unmount } = renderHook(
      ({ client, queryKey }: { client: QueryClient; queryKey: QueryKey }) =>
        useAuthBootstrapQueryGate(client, queryKey),
      {
        initialProps: { client: clientA, queryKey: keyA },
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            AuthBootstrapContext.Provider,
            { value: true },
            createElement(
              CommittedAuthBootstrapContext.Provider,
              { value: activeCommitted },
              children
            )
          ),
      }
    )

    // Switch to clientB, keyB, and committedB while marking committedA settled so a stale callback would no-op.
    committedA.current = { pending: false, active: true }
    activeCommitted = committedB
    rerender({ client: clientB, queryKey: keyB })

    expect(() => result.current.cancelIfBlocked()).toThrow(CancelledError)

    expect(clientB.getQueryState(keyB)?.isInvalidated).toBe(true)
    expect(clientB.getQueryState(keyA)?.isInvalidated).toBe(false)
    expect(clientA.getQueryState(keyA)?.isInvalidated).toBe(false)
    expect(clientA.getQueryState(keyB)?.isInvalidated).toBe(false)

    unmount()
    clientA.clear()
    clientB.clear()
  })

  it("cancels and invalidates when committed bootstrap is inactive even if pending is false", () => {
    const client = createTestClient()
    const queryKey: QueryKey = ["inactive-bootstrap"]
    client.setQueryData(queryKey, ["stale"])
    const inactiveCommitted: { current: CommittedAuthBootstrap } = {
      current: { pending: false, active: false },
    }

    const { result, unmount } = renderHook(() => useAuthBootstrapQueryGate(client, queryKey), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(
          AuthBootstrapContext.Provider,
          { value: false },
          createElement(
            CommittedAuthBootstrapContext.Provider,
            { value: inactiveCommitted },
            children
          )
        ),
    })

    expect(() => result.current.cancelIfBlocked()).toThrow(CancelledError)
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true)

    unmount()
    client.clear()
  })
})

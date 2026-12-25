import { useLayoutEffect, type PropsWithChildren } from "react"
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react"
import {
  CancelledError,
  onlineManager,
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from "@tanstack/react-query"
import { HttpResponse, http } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { registerSigningKeyAccessor, resetEtagCache } from "@/api/client"
import { etagCache } from "@/api/interceptors/etagCache"
import { createQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import { useAuthBootstrapQueryGate } from "@/contexts/AuthBootstrapContext"
import { AuthContext, AuthProvider, currentUserQueryKey, useAuth } from "@/contexts/AuthContext"
import { ENCRYPTED_CACHE_PLACEHOLDER_USER_ID, SSR_STUB_USER_ID } from "@/stores/authIdentity"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"
import type { PendingMfaState } from "@/types/Auth"
import type { User } from "@/types/User"

const signingKey = "a".repeat(32)
const user42: User = {
  ...testUser,
  id: "42",
  email: "user42@example.com",
  full_name: "User Forty Two",
}

const pendingMfaFixture: PendingMfaState = {
  reason: "login",
  user_id: user42.id,
  methods: [],
}

describe("AuthContext barrier, fallback defaults, and lifecycle behavior", () => {
  const clients: QueryClient[] = []
  const trackClient = (client: QueryClient) => {
    clients.push(client)
    return client
  }

  const resetAll = () => {
    cleanup()
    for (const client of clients.splice(0)) {
      client.clear()
    }
    onlineManager.setOnline(true)
    useAuthStore.setState(useAuthStore.getInitialState(), true)
    setQueryCacheIdentity(null)
    registerSigningKeyAccessor(() => null)
    resetEtagCache()
    localStorage.clear()
    sessionStorage.clear()
    acceptBrowserSessionGeneration()
    invalidateSessionEpoch()
    useLogoutNoticeStore.getState().clear()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  }

  beforeEach(() => {
    resetAll()
    server.use(
      http.get("*/users/me", () => HttpResponse.json({ detail: "Unauthorized" }, { status: 401 })),
      http.get("*/auth/session/signing-key", () => HttpResponse.json({ signing_key: signingKey }))
    )
  })

  afterEach(() => {
    resetAll()
  })

  it("returns false for default logout/MFA actions, false authOperation, promise refresh, and working resetEtagCache outside AuthProvider", async () => {
    useAuthStore.setState({
      user: null,
      loading: false,
      pendingMfa: null,
      authOperation: false,
    })
    etagCache.set("auth-default-key", '"etag-1"')
    expect(etagCache.get("auth-default-key")).toBe('"etag-1"')

    const { result } = renderHook(() => useAuth())

    expect(result.current.authOperation).toBe(false)
    expect(result.current.loading).toBe(false)
    expect(result.current.isAuth).toBe(false)
    expect(result.current.user).toBeNull()
    expect(result.current.pendingMfa).toBeNull()

    await act(async () => {
      await expect(result.current.logout()).resolves.toBe(false)
      await expect(result.current.submitMfaChallenge({ code: "123456" })).resolves.toBe(false)
      const refreshPromise = result.current.refresh()
      expect(refreshPromise).toBeInstanceOf(Promise)
      await expect(refreshPromise).resolves.toBeUndefined()
      result.current.resetEtagCache()
    })

    expect(etagCache.get("auth-default-key")).toBeUndefined()
  })

  it("lets explicit null context user/pendingMfa and custom context actions override stale Zustand state", () => {
    useAuthStore.setState({
      user: user42,
      loading: false,
      pendingMfa: pendingMfaFixture,
      authOperation: false,
    })
    const customSetUser = vi.fn()
    const wrapper = ({ children }: PropsWithChildren) => (
      <AuthContext.Provider
        value={{
          user: null,
          pendingMfa: null,
          loading: true,
          login: async () => null,
          logout: async () => false,
          setUser: customSetUser,
          refresh: async () => undefined,
          submitMfaChallenge: async () => false,
          requireMfa: async () => null,
          endExpiredSession: vi.fn(),
          resetEtagCache,
          authOperation: false,
        }}
      >
        {children}
      </AuthContext.Provider>
    )

    const { result } = renderHook(() => useAuth(), { wrapper })

    expect(result.current.user).toBeNull()
    expect(result.current.isAuth).toBe(false)
    expect(result.current.pendingMfa).toBeNull()
    expect(result.current.loading).toBe(true)
    expect(result.current.setUser).toBe(customSetUser)
  })

  it("keeps committed bootstrap active during initial child layout effect while offline and marks it inactive on unmount", () => {
    onlineManager.setOnline(false)
    const queryClient = trackClient(new QueryClient())
    let layoutError: unknown = null
    let layoutRan = false
    let capturedCancelIfBlocked: (() => void) | null = null

    function LayoutProbe() {
      const client = useQueryClient()
      const { cancelIfBlocked } = useAuthBootstrapQueryGate(client, ["events", "list", "en"])
      useLayoutEffect(() => {
        capturedCancelIfBlocked = cancelIfBlocked
        layoutRan = true
        try {
          cancelIfBlocked()
        } catch (error) {
          layoutError = error
        }
      }, [cancelIfBlocked])
      return <div>mounted</div>
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <LayoutProbe />
        </AuthProvider>
      </QueryClientProvider>
    )

    expect(layoutRan).toBe(true)
    expect(layoutError).toBeNull()
    expect(screen.getByText("mounted")).toBeInTheDocument()

    view.unmount()
    expect(capturedCancelIfBlocked).not.toBeNull()
    expect(() => capturedCancelIfBlocked?.()).toThrow(CancelledError)
  })

  it("withholds children for callable profiles and non-string/non-number coerced ids while allowing valid placeholders for anonymous sessions", async () => {
    const queryClient = trackClient(createQueryClient())

    const view = render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <div>protected-content</div>
        </AuthProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(useAuthStore.getState().loading).toBe(false))
    expect(screen.getByText("protected-content")).toBeInTheDocument()

    const callableStub = Object.assign(() => undefined, { id: SSR_STUB_USER_ID })
    act(() => {
      queryClient.setQueryData(currentUserQueryKey, () => callableStub)
    })
    await waitFor(() => expect(screen.queryByText("protected-content")).not.toBeInTheDocument())

    act(() => {
      queryClient.setQueryData(currentUserQueryKey, { id: [SSR_STUB_USER_ID] })
    })
    expect(screen.queryByText("protected-content")).not.toBeInTheDocument()

    act(() => {
      queryClient.setQueryData(currentUserQueryKey, { id: SSR_STUB_USER_ID })
    })
    await waitFor(() => expect(screen.getByText("protected-content")).toBeInTheDocument())

    act(() => {
      queryClient.setQueryData(currentUserQueryKey, { id: "spoof-lhci-" })
    })
    await waitFor(() => expect(screen.queryByText("protected-content")).not.toBeInTheDocument())

    act(() => {
      queryClient.setQueryData(currentUserQueryKey, { id: -1 })
    })
    await waitFor(() => expect(screen.getByText("protected-content")).toBeInTheDocument())

    act(() => {
      queryClient.setQueryData(currentUserQueryKey, { id: ENCRYPTED_CACHE_PLACEHOLDER_USER_ID })
    })
    expect(screen.getByText("protected-content")).toBeInTheDocument()

    act(() => {
      queryClient.setQueryData(currentUserQueryKey, { id: "lhci-mock-user" })
    })
    expect(screen.getByText("protected-content")).toBeInTheDocument()

    view.unmount()
  })

  it("accepts matching numeric profile ids for confirmed owners and rejects placeholder or coerced ids", async () => {
    server.use(http.get("*/users/me", () => HttpResponse.json(user42)))
    const queryClient = trackClient(createQueryClient())

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <div>confirmed-content</div>
        </AuthProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(useAuthStore.getState().user?.id).toBe("42"))
    expect(screen.getByText("confirmed-content")).toBeInTheDocument()

    act(() => {
      queryClient.setQueryData(currentUserQueryKey, { ...user42, id: 42 })
    })
    expect(screen.getByText("confirmed-content")).toBeInTheDocument()

    for (const invalidProfile of [
      { id: ["42"] },
      { id: SSR_STUB_USER_ID },
      { id: ENCRYPTED_CACHE_PLACEHOLDER_USER_ID },
      { id: "lhci-mock-user" },
      Object.assign(() => undefined, { id: "42" }),
    ]) {
      act(() => {
        queryClient.setQueryData(currentUserQueryKey, () => invalidProfile)
      })
      await waitFor(() => expect(screen.queryByText("confirmed-content")).not.toBeInTheDocument())

      act(() => {
        queryClient.setQueryData(currentUserQueryKey, user42)
      })
      await waitFor(() => expect(screen.getByText("confirmed-content")).toBeInTheDocument())
    }
  })

  it("closes and reopens the render barrier on cache-identity changes even when users/me is absent", async () => {
    const queryClient = trackClient(createQueryClient())

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <div>identity-gated</div>
        </AuthProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(useAuthStore.getState().loading).toBe(false))
    act(() => {
      queryClient.removeQueries({ queryKey: currentUserQueryKey })
    })
    expect(queryClient.getQueryData(currentUserQueryKey)).toBeUndefined()
    expect(screen.getByText("identity-gated")).toBeInTheDocument()

    act(() => {
      setQueryCacheIdentity("other-owner")
    })
    await waitFor(() => expect(screen.queryByText("identity-gated")).not.toBeInTheDocument())

    act(() => {
      setQueryCacheIdentity(null)
    })
    await waitFor(() => expect(screen.getByText("identity-gated")).toBeInTheDocument())
  })

  it("rebinds barrier checks and query-cache subscriptions when QueryClient swaps and unsubscribes on unmount", async () => {
    const clientA = trackClient(createQueryClient())
    const clientB = trackClient(createQueryClient())
    const clientC = trackClient(createQueryClient())

    expect(clientA.getQueryCache().hasListeners()).toBe(false)

    const view = render(
      <QueryClientProvider client={clientA}>
        <AuthProvider>
          <div>swappable-content</div>
        </AuthProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(useAuthStore.getState().loading).toBe(false))
    expect(screen.getByText("swappable-content")).toBeInTheDocument()
    expect(clientA.getQueryCache().hasListeners()).toBe(true)

    clientB.setQueryData(currentUserQueryKey, { id: "foreign-account" })
    view.rerender(
      <QueryClientProvider client={clientB}>
        <AuthProvider>
          <div>swappable-content</div>
        </AuthProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(screen.queryByText("swappable-content")).not.toBeInTheDocument())
    expect(clientA.getQueryCache().hasListeners()).toBe(false)
    expect(clientB.getQueryCache().hasListeners()).toBe(true)

    view.rerender(
      <QueryClientProvider client={clientC}>
        <AuthProvider>
          <div>swappable-content</div>
        </AuthProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(screen.getByText("swappable-content")).toBeInTheDocument())
    expect(clientB.getQueryCache().hasListeners()).toBe(false)
    expect(clientC.getQueryCache().hasListeners()).toBe(true)

    act(() => {
      clientC.setQueryData(currentUserQueryKey, { id: "foreign-after-swap" })
    })
    await waitFor(() => expect(screen.queryByText("swappable-content")).not.toBeInTheDocument())

    view.unmount()
    expect(clientC.getQueryCache().hasListeners()).toBe(false)
  })
})

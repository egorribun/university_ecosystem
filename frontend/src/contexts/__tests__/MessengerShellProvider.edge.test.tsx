import { useLayoutEffect, type ReactNode } from "react"
import { act, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { beginMessengerOperation } from "@/hooks/messengerProjection"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { DEFAULT_MESSENGER_CONTEXT, useMessenger } from "../MessengerContextCore"

interface MockAuthState {
  isAuth: boolean
  user?: { id: string } | null
}

const mocks = vi.hoisted(() => ({
  useAuth: vi.fn<() => MockAuthState>(),
  getChats: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: mocks.useAuth,
}))

vi.mock("@/api/chat", () => ({
  chatApi: {
    getChats: mocks.getChats,
  },
}))

import { MessengerShellProvider } from "../MessengerShellProvider"

function createTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: Infinity,
      },
    },
  })
}

function ShellProbe({
  onCommit,
}: {
  onCommit?: (unreadCount: number) => void
} = {}) {
  const ctx = useMessenger()
  useLayoutEffect(() => {
    onCommit?.(ctx.unreadCount)
  }, [ctx.unreadCount, onCommit])
  return <output aria-label="shell-unread">{ctx.unreadCount}</output>
}

function renderWithClient(queryClient: QueryClient, children: ReactNode = <ShellProbe />) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MessengerShellProvider>{children}</MessengerShellProvider>
    </QueryClientProvider>
  )
}

async function flushIdleFetch(delayMs: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(delayMs)
  })
  await act(async () => {
    await vi.dynamicImportSettled()
    await vi.advanceTimersByTimeAsync(0)
  })
}

describe("MessengerShellProvider edge contracts", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    acceptBrowserSessionGeneration()
    Reflect.deleteProperty(window, "requestIdleCallback")
    Reflect.deleteProperty(window, "cancelIdleCallback")
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    mocks.getChats.mockResolvedValue({
      items: [{ id: "c1", participants: [], unread_count: 4 }],
      has_more: false,
      next_cursor: null,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.clearAllMocks()
    Reflect.deleteProperty(window, "requestIdleCallback")
    Reflect.deleteProperty(window, "cancelIdleCallback")
  })

  it("does not fetch chats when signed out or during LHCI audits even after idle delay", async () => {
    const queryClient = createTestClient()

    mocks.useAuth.mockReturnValue({ isAuth: false, user: null })
    const signedOutView = renderWithClient(queryClient)
    await flushIdleFetch(2_000)
    expect(mocks.getChats).not.toHaveBeenCalled()
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")
    signedOutView.unmount()

    vi.stubEnv("VITE_LHCI", "true")
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    const lhciView = renderWithClient(queryClient)
    await flushIdleFetch(2_000)
    expect(mocks.getChats).not.toHaveBeenCalled()
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")
    lhciView.unmount()

    queryClient.clear()
  })

  it("gates unread badge immediately on account switch, applies chat projections, and respects 30s staleTime", async () => {
    const queryClient = createTestClient()
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    const committedCounts: number[] = []

    const view = renderWithClient(
      queryClient,
      <ShellProbe onCommit={(count) => committedCounts.push(count)} />
    )
    await flushIdleFetch(1_500)
    expect(mocks.getChats).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("4")

    // Pending deleteChat projection hides chat c1 from the shell unread count.
    act(() => {
      beginMessengerOperation(queryClient, "user-a", "c1", { kind: "deleteChat" })
    })
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")

    // Switch directly from hydrated user-a to user-b: user-b must never inherit user-a's idle readiness.
    committedCounts.length = 0
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-b" } })
    queryClient.setQueryData(["chats"], {
      items: [{ id: "c-prev", participants: [], unread_count: 7 }],
      has_more: false,
      next_cursor: null,
    })
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MessengerShellProvider>
          <ShellProbe onCommit={(count) => committedCounts.push(count)} />
        </MessengerShellProvider>
      </QueryClientProvider>
    )
    expect(committedCounts).toEqual([0])
    expect(mocks.getChats).toHaveBeenCalledTimes(1)
    view.unmount()

    // Within 30_000ms staleTime, remounting reuses cached chats without refetching; past 30_000ms it refetches.
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    const freshView = renderWithClient(queryClient)
    await flushIdleFetch(1_500)
    expect(mocks.getChats).toHaveBeenCalledTimes(1)
    freshView.unmount()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    const staleView = renderWithClient(queryClient)
    await flushIdleFetch(1_500)
    expect(mocks.getChats).toHaveBeenCalledTimes(2)
    staleView.unmount()
    queryClient.clear()
  })

  it("resets idle readiness on sign-out so the same user re-entering waits for a fresh idle window", async () => {
    const queryClient = createTestClient()
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })

    const view = renderWithClient(queryClient)
    await flushIdleFetch(1_500)
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("4")
    expect(mocks.getChats).toHaveBeenCalledTimes(1)

    // Sign out
    mocks.useAuth.mockReturnValue({ isAuth: false, user: null })
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MessengerShellProvider>
          <ShellProbe />
        </MessengerShellProvider>
      </QueryClientProvider>
    )
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")

    // Sign back in as the same user — cached query data must stay gated until the new idle window fires
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MessengerShellProvider>
          <ShellProbe />
        </MessengerShellProvider>
      </QueryClientProvider>
    )
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")

    await flushIdleFetch(1_500)
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("4")
    queryClient.clear()
  })

  it("starts idle hydration when auth transitions from signed out to signed in", async () => {
    const queryClient = createTestClient()
    mocks.useAuth.mockReturnValue({ isAuth: false, user: null })

    const view = renderWithClient(queryClient)
    await flushIdleFetch(1_500)
    expect(mocks.getChats).not.toHaveBeenCalled()
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")

    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-b" } })
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MessengerShellProvider>
          <ShellProbe />
        </MessengerShellProvider>
      </QueryClientProvider>
    )

    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")
    await flushIdleFetch(1_500)
    expect(mocks.getChats).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("4")
    queryClient.clear()
  })

  it("distinguishes an authenticated user without an id from a blank user id string", async () => {
    const queryClient = createTestClient()
    mocks.useAuth.mockReturnValue({ isAuth: true, user: undefined })

    const view = renderWithClient(queryClient)
    await flushIdleFetch(1_500)
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("4")

    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "" } })
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MessengerShellProvider>
          <ShellProbe />
        </MessengerShellProvider>
      </QueryClientProvider>
    )

    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")
    queryClient.clear()
  })

  it("cancels pending fallback timeout on unmount and on rapid user identity switches", async () => {
    const queryClient = createTestClient()
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })

    const unmountView = renderWithClient(queryClient)
    unmountView.unmount()
    await flushIdleFetch(2_000)
    expect(mocks.getChats).not.toHaveBeenCalled()

    const view = renderWithClient(queryClient)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })

    // Switch away to user-b before user-a's first 1500ms timer expires
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-b" } })
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MessengerShellProvider>
          <ShellProbe />
        </MessengerShellProvider>
      </QueryClientProvider>
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    // Switch back to user-a; its old timer (due at t=1500ms) must have been cleared
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MessengerShellProvider>
          <ShellProbe />
        </MessengerShellProvider>
      </QueryClientProvider>
    )

    // Advance 500ms (t=1600ms): past old timer's 1500ms mark, before new timer's 2600ms mark
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
      await vi.dynamicImportSettled()
    })
    expect(mocks.getChats).not.toHaveBeenCalled()
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("0")

    // Remaining 1000ms completes the new idle window
    await flushIdleFetch(1_000)
    expect(mocks.getChats).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("4")
    queryClient.clear()
  })

  it("schedules no idle work while signed out or during a Lighthouse audit", () => {
    const requestIdleCallback = vi.fn(() => 7)
    Object.assign(window, { requestIdleCallback, cancelIdleCallback: vi.fn() })
    const queryClient = createTestClient()

    mocks.useAuth.mockReturnValue({ isAuth: false, user: null })
    renderWithClient(queryClient).unmount()
    expect(requestIdleCallback).not.toHaveBeenCalled()

    vi.stubEnv("VITE_LHCI", "true")
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    renderWithClient(queryClient).unmount()
    expect(requestIdleCallback).not.toHaveBeenCalled()

    Reflect.deleteProperty(window, "requestIdleCallback")
    renderWithClient(queryClient)
    expect(vi.getTimerCount()).toBe(0)
    vi.unstubAllEnvs()
    mocks.useAuth.mockReturnValue({ isAuth: false, user: null })
    renderWithClient(queryClient)
    expect(vi.getTimerCount()).toBe(0)
    queryClient.clear()
  })

  it("loads the badge after the idle delay even when the browser never reports idle", async () => {
    const queryClient = createTestClient()
    // A permanently busy page: an idle callback only runs once its deadline passes.
    Object.assign(window, {
      requestIdleCallback: (callback: () => void, options?: { timeout?: number }) =>
        window.setTimeout(callback, options?.timeout ?? 3_600_000),
      cancelIdleCallback: (handle: number) => window.clearTimeout(handle),
    })

    renderWithClient(queryClient)
    await flushIdleFetch(1_500)

    expect(mocks.getChats).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("status", { name: "shell-unread" })).toHaveTextContent("4")
    queryClient.clear()
  })

  it("serves the shared default context while nothing is unread", async () => {
    const queryClient = createTestClient()
    const seen: unknown[] = []
    function ContextProbe() {
      seen.push(useMessenger())
      return null
    }
    mocks.getChats.mockResolvedValue({ items: [], has_more: false, next_cursor: null })

    renderWithClient(queryClient, <ContextProbe />)
    await flushIdleFetch(1_500)

    expect(mocks.getChats).toHaveBeenCalledTimes(1)
    expect(seen.length).toBeGreaterThan(0)
    for (const value of seen) expect(value).toBe(DEFAULT_MESSENGER_CONTEXT)
    queryClient.clear()
  })
})

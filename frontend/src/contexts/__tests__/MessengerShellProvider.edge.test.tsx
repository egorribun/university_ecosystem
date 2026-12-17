import { type ReactNode } from "react"
import { act, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useMessenger } from "../MessengerContextCore"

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

function ShellProbe() {
  const ctx = useMessenger()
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

  it("schedules neither timers nor idle callbacks when signed out or during LHCI audits", () => {
    const queryClient = createTestClient()

    // Signed out without requestIdleCallback -> zero pending timers
    mocks.useAuth.mockReturnValue({ isAuth: false, user: null })
    const signedOutTimerView = renderWithClient(queryClient)
    expect(vi.getTimerCount()).toBe(0)
    signedOutTimerView.unmount()

    // Signed out with requestIdleCallback -> idle callback not called
    const requestIdleCallback = vi.fn(() => 7)
    Object.assign(window, { requestIdleCallback, cancelIdleCallback: vi.fn() })
    const signedOutIdleView = renderWithClient(queryClient)
    expect(requestIdleCallback).not.toHaveBeenCalled()
    signedOutIdleView.unmount()

    // Signed in during LHCI with requestIdleCallback -> idle callback not called
    vi.stubEnv("VITE_LHCI", "true")
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    const lhciIdleView = renderWithClient(queryClient)
    expect(requestIdleCallback).not.toHaveBeenCalled()
    lhciIdleView.unmount()

    // Signed in during LHCI without requestIdleCallback -> zero pending timers
    Reflect.deleteProperty(window, "requestIdleCallback")
    Reflect.deleteProperty(window, "cancelIdleCallback")
    const lhciTimerView = renderWithClient(queryClient)
    expect(vi.getTimerCount()).toBe(0)
    lhciTimerView.unmount()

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
    expect(vi.getTimerCount()).toBe(1)
    unmountView.unmount()
    expect(vi.getTimerCount()).toBe(0)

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
})

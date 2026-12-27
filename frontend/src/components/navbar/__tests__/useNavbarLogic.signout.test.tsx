import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { User } from "@/types/User"

const SIGNED_IN_USER: User = {
  id: "user-1",
  email: "student@example.test",
  is_active: true,
  role: "student",
}

const mocks = vi.hoisted(() => ({
  pathname: "/",
  viewport: "phone" as "phone" | "tablet" | "desktop",
  reducedMotion: false,
  user: null as User | null,
  navigate: vi.fn(),
  logout: vi.fn((): Promise<boolean> => Promise.resolve(false)),
  logWarning: vi.fn(),
  logError: vi.fn(),
  scrollToTop: vi.fn(),
  markScrollFromBottom: vi.fn(),
  isSamePath: vi.fn(() => false),
  getNavigationConfig: vi.fn(() => [{ to: "/dashboard" }]),
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname: mocks.pathname } }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))
vi.mock("@/app/logger", () => ({
  logWarning: (...args: unknown[]) => mocks.logWarning(...args),
  logError: (...args: unknown[]) => mocks.logError(...args),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: mocks.user,
    isAuth: Boolean(mocks.user),
    loading: false,
    logout: mocks.logout,
  }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    if (query.includes("prefers-reduced-motion")) return mocks.reducedMotion
    if (query.includes("min-width")) return mocks.viewport === "tablet"
    if (query.includes("1024px")) return mocks.viewport === "phone"
    return false
  },
}))
vi.mock("@/hooks/useFocusTrap", () => ({
  default: () => ({ current: null }),
}))
vi.mock("@/hooks/useScrollRestoration", () => ({
  default: () => ({
    scrollToTop: mocks.scrollToTop,
    markScrollFromBottom: mocks.markScrollFromBottom,
    isSamePath: mocks.isSamePath,
  }),
}))
vi.mock("@/hooks/ui/useScrollBehavior", () => ({
  useScrollBehavior: () => ({ isScrolled: false }),
}))
vi.mock("@/config/navigation", () => ({
  getNavigationConfig: mocks.getNavigationConfig,
}))

import { useNavbarLogic } from "@/components/navbar/useNavbarLogic"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { useAuthStore } from "@/stores/useAuthStore"

describe("useNavbarLogic sign-out and navigation contracts", () => {
  beforeEach(() => {
    mocks.pathname = "/"
    mocks.viewport = "phone"
    mocks.reducedMotion = false
    mocks.user = null
    mocks.navigate = vi.fn()
    mocks.logout = vi.fn((): Promise<boolean> => Promise.resolve(false))
    mocks.logWarning.mockReset()
    mocks.logError.mockReset()
    mocks.scrollToTop.mockReset()
    mocks.markScrollFromBottom.mockReset()
    mocks.isSamePath.mockReset().mockReturnValue(false)
    mocks.getNavigationConfig.mockClear()
    useAuthStore.setState({ user: null, loading: false })
    useLogoutNoticeStore.setState({ pending: false, failed: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("navigates immediately without warning or waiting when the auth store is already cleared", async () => {
    vi.useFakeTimers()
    mocks.logout.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useNavbarLogic())

    act(() => result.current.onLogout())
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/login", replace: true })
    expect(mocks.logWarning).not.toHaveBeenCalled()

    await act(() => vi.advanceTimersByTimeAsync(20_000))
    act(() => {
      useAuthStore.setState({ user: SIGNED_IN_USER, loading: false })
      useAuthStore.setState({ user: null, loading: false })
    })
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
    expect(mocks.logWarning).not.toHaveBeenCalled()
  })

  it("waits for the auth store user to clear, ignores unrelated updates, and navigates once without later warnings", async () => {
    vi.useFakeTimers()
    useAuthStore.setState({ user: SIGNED_IN_USER, loading: true })
    mocks.logout.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useNavbarLogic())

    act(() => result.current.onLogout())
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(mocks.navigate).not.toHaveBeenCalled()

    act(() => useAuthStore.setState({ loading: false }))
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(mocks.navigate).not.toHaveBeenCalled()

    act(() => useAuthStore.setState({ user: null }))
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/login", replace: true })
    expect(mocks.logWarning).not.toHaveBeenCalled()

    await act(() => vi.advanceTimersByTimeAsync(20_000))
    act(() => {
      useAuthStore.setState({ user: SIGNED_IN_USER, loading: false })
      useAuthStore.setState({ user: null, loading: false })
    })
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
    expect(mocks.logWarning).not.toHaveBeenCalled()
  })

  it("does not navigate or warn when unmounted while waiting for store sign-out", async () => {
    vi.useFakeTimers()
    useAuthStore.setState({ user: SIGNED_IN_USER, loading: false })
    mocks.logout.mockResolvedValueOnce(true)
    const { result, unmount } = renderHook(() => useNavbarLogic())

    act(() => result.current.onLogout())
    await act(() => vi.advanceTimersByTimeAsync(0))

    act(() => {
      unmount()
      useAuthStore.setState({ user: null })
    })
    await act(() => vi.advanceTimersByTimeAsync(20_000))

    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.logWarning).not.toHaveBeenCalled()
  })

  it("uses updated logout and navigate handlers after re-rendering", async () => {
    const firstLogout = vi.fn((): Promise<boolean> => Promise.resolve(true))
    const firstNavigate = vi.fn()
    const secondLogout = vi.fn((): Promise<boolean> => Promise.resolve(true))
    const secondNavigate = vi.fn()
    mocks.logout = firstLogout
    mocks.navigate = firstNavigate

    const { result, rerender } = renderHook(() => useNavbarLogic())

    mocks.logout = secondLogout
    mocks.navigate = secondNavigate
    rerender()

    act(() => result.current.onLogout())

    await waitFor(() =>
      expect(secondNavigate).toHaveBeenCalledExactlyOnceWith({ to: "/login", replace: true })
    )
    expect(secondLogout).toHaveBeenCalledOnce()
    expect(firstLogout).not.toHaveBeenCalled()
    expect(firstNavigate).not.toHaveBeenCalled()
  })

  it("omits the search key when navigating to a route without search parameters", () => {
    const { result } = renderHook(() => useNavbarLogic())

    act(() => result.current.go("/news"))

    expect(mocks.navigate).toHaveBeenCalledOnce()
    const bareNavigationTarget = mocks.navigate.mock.calls[0]?.[0] as Record<string, unknown>
    expect(bareNavigationTarget).toStrictEqual({ to: "/news" })
    expect(Object.hasOwn(bareNavigationTarget, "search")).toBe(false)

    act(() => result.current.go("/settings", { tab: "security" }))
    expect(mocks.navigate.mock.calls[1]?.[0]).toStrictEqual({
      to: "/settings",
      search: { tab: "security" },
    })
  })

  it("stops watching the auth store once the wait for it ends", async () => {
    vi.useFakeTimers()
    useAuthStore.setState({ user: SIGNED_IN_USER, loading: false })
    mocks.logout = vi.fn((): Promise<boolean> => Promise.resolve(true))
    const subscribe = useAuthStore.subscribe
    const released = vi.fn()
    const spy = vi.spyOn(useAuthStore, "subscribe").mockImplementation((listener) => {
      const unsubscribe = subscribe(listener)
      return () => {
        released()
        unsubscribe()
      }
    })
    const { result } = renderHook(() => useNavbarLogic())

    await act(async () => {
      result.current.onLogout()
      await Promise.resolve()
    })
    expect(released).not.toHaveBeenCalled()
    await act(async () => {
      await vi.runAllTimersAsync()
    })

    expect(released).toHaveBeenCalled()
    spy.mockRestore()
  })
})

import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

type UserDouble = {
  role?: string
  full_name?: string | null
  avatar_url?: string | null
  avatar_updated_at?: number | null
  avatar_version?: number | null
  updated_at?: string | null
}

const mocks = vi.hoisted(() => ({
  pathname: "/",
  viewport: "phone" as "phone" | "tablet" | "desktop",
  widthPx: null as number | null,
  reducedMotion: false,
  user: null as UserDouble | null,
  navigate: vi.fn(),
  logout: vi.fn((): Promise<boolean> => Promise.resolve(false)),
  logWarning: vi.fn(),
  logError: vi.fn(),
  scrollToTop: vi.fn(),
  markScrollFromBottom: vi.fn(),
  isSamePath: vi.fn(),
  focusOptions: undefined as
    { active: boolean; onDeactivate?: () => void; escapeDeactivates?: boolean } | undefined,
  mediaQueries: [] as string[],
  getNavigationConfig: vi.fn(() => [{ to: "/dashboard" }]),
  parseCacheVersion: vi.fn(() => "cache-v"),
  namespaces: [] as unknown[],
  samePathFor: null as ((pathname: string) => (to: string) => boolean) | null,
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname: mocks.pathname } }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: (namespaces?: unknown) => {
    mocks.namespaces.push(namespaces)
    return {
      t: (key: string, options?: { name?: string }) =>
        options?.name ? `${key}:${options.name}` : key,
    }
  },
}))
vi.mock("@/app/logger", () => ({ logWarning: mocks.logWarning, logError: mocks.logError }))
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
    mocks.mediaQueries.push(query)
    if (query.includes("prefers-reduced-motion")) return mocks.reducedMotion
    if (mocks.widthPx !== null) {
      if (query.includes("min-width: 1024px")) return mocks.widthPx >= 1024 && mocks.widthPx < 1350
      if (query.includes("max-width: 1024px")) return mocks.widthPx <= 1024
      return false
    }
    if (query.includes("min-width")) return mocks.viewport === "tablet"
    if (query.includes("1024px")) return mocks.viewport === "phone"
    return false
  },
}))
vi.mock("@/hooks/useFocusTrap", () => ({
  default: (options: {
    active: boolean
    onDeactivate?: () => void
    escapeDeactivates?: boolean
  }) => {
    mocks.focusOptions = options
    return { current: null }
  },
}))
vi.mock("@/hooks/useScrollRestoration", () => ({
  default: (pathname: string) => ({
    scrollToTop: mocks.scrollToTop,
    markScrollFromBottom: mocks.markScrollFromBottom,
    isSamePath: mocks.samePathFor ? mocks.samePathFor(pathname) : mocks.isSamePath,
  }),
}))
vi.mock("@/hooks/ui/useScrollBehavior", () => ({
  useScrollBehavior: () => ({ isScrolled: true }),
}))
vi.mock("@/config/navigation", () => ({ getNavigationConfig: mocks.getNavigationConfig }))
vi.mock("@/utils/cache", () => ({ parseCacheVersion: mocks.parseCacheVersion }))

import { useNavbarLogic } from "@/components/navbar/useNavbarLogic"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { useAuthStore } from "@/stores/useAuthStore"

describe("useNavbarLogic", () => {
  beforeEach(() => {
    mocks.pathname = "/"
    mocks.viewport = "phone"
    mocks.widthPx = null
    mocks.reducedMotion = false
    mocks.user = null
    mocks.navigate.mockReset()
    mocks.logout.mockReset().mockResolvedValue(false)
    mocks.logWarning.mockReset()
    mocks.logError.mockReset()
    useAuthStore.setState({ user: null })
    useLogoutNoticeStore.setState({ pending: false, failed: false })
    mocks.scrollToTop.mockReset()
    mocks.markScrollFromBottom.mockReset()
    mocks.isSamePath.mockReset().mockReturnValue(false)
    mocks.getNavigationConfig.mockClear()
    mocks.parseCacheVersion.mockClear()
    mocks.focusOptions = undefined
    mocks.mediaQueries = []
    mocks.namespaces.length = 0
    mocks.samePathFor = null
  })

  it("derives anonymous and authenticated presentation state", async () => {
    const { result, rerender } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    expect(result.current.user).toBeNull()
    // Avatar presentation moved into AccountMenu; the hook no longer derives it.
    expect(result.current).not.toHaveProperty("profileAlt")
    expect(result.current).not.toHaveProperty("avatarSource")
    expect(mocks.focusOptions?.escapeDeactivates).toBe(false)
    expect(result.current.isAuth).toBe(false)
    expect(result.current.viewport).toBe("phone")
    expect(result.current.isMobile).toBe(true)
    expect(result.current.isTablet).toBe(false)
    expect(result.current.isDesktop).toBe(false)

    mocks.user = {
      role: "student",
      full_name: "Ada",
      avatar_url: "https://cdn.test/ada.webp",
      avatar_updated_at: 7,
    }
    rerender()

    expect(result.current.isAuth).toBe(true)
    expect(result.current.user).toBe(mocks.user)
    expect(mocks.getNavigationConfig).toHaveBeenLastCalledWith(expect.any(Function), "student")
    expect(mocks.parseCacheVersion).not.toHaveBeenCalled()
  })

  it("exposes mutually exclusive phone, tablet, and desktop states", async () => {
    const { result, rerender } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.viewport).toBe("phone"))

    mocks.viewport = "tablet"
    rerender()
    await waitFor(() => expect(result.current.viewport).toBe("tablet"))
    expect([result.current.isMobile, result.current.isTablet, result.current.isDesktop]).toEqual([
      false,
      true,
      false,
    ])

    mocks.viewport = "desktop"
    rerender()
    await waitFor(() => expect(result.current.viewport).toBe("desktop"))
    expect([result.current.isMobile, result.current.isTablet, result.current.isDesktop]).toEqual([
      false,
      false,
      true,
    ])
  })

  it("reserves the full labelled navigation for the wide desktop envelope", async () => {
    renderHook(() => useNavbarLogic())

    await waitFor(() =>
      expect(mocks.mediaQueries).toContain(
        "(min-width: 1024px) and (max-width: calc(1350px - 0.02px))"
      )
    )
  })

  it("uses the drawer through 1024px and tablet overflow only above it", async () => {
    const { result, rerender } = renderHook(() => useNavbarLogic())
    const cases = [
      [768, "phone"],
      [1024, "phone"],
      [1025, "tablet"],
      [1349, "tablet"],
      [1350, "desktop"],
    ] as const

    for (const [widthPx, viewport] of cases) {
      mocks.widthPx = widthPx
      rerender()
      await waitFor(() => expect(result.current.viewport).toBe(viewport))
    }

    expect(mocks.mediaQueries).toContain("(max-width: 1024px)")
  })

  it("recognizes dashboard descendants and exact non-dashboard routes", async () => {
    const { result, rerender } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    expect(result.current.isActive("/dashboard")).toBe(true)
    expect(result.current.isActive("/news")).toBe(false)

    mocks.pathname = "/dashboard"
    rerender()
    expect(result.current.isActive("/dashboard")).toBe(true)

    mocks.pathname = "/dashboard/activity"
    rerender()
    expect(result.current.isActive("/dashboard")).toBe(true)

    mocks.pathname = "/dashboardish"
    rerender()
    expect(result.current.isActive("/dashboard")).toBe(false)

    mocks.pathname = "/news"
    rerender()
    expect(result.current.isActive("/news")).toBe(true)

    mocks.pathname = "/news/article-1"
    rerender()
    expect(result.current.isActive("/news")).toBe(true)
    expect(result.current.isActive("/new")).toBe(false)
  })

  it("scrolls same-route navigation and navigates to a different route", async () => {
    const { result, rerender } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    mocks.isSamePath.mockImplementation((to: string) => to === "/same")
    act(() => result.current.go("/same"))
    expect(mocks.scrollToTop).toHaveBeenCalledWith("smooth")

    mocks.reducedMotion = true
    rerender()
    act(() => result.current.go("/same"))
    expect(mocks.scrollToTop).toHaveBeenLastCalledWith("auto")

    act(() => result.current.go("/news"))
    expect(mocks.markScrollFromBottom).toHaveBeenCalledOnce()
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/news" })

    // A tab target on the current path still navigates: the tab may differ.
    act(() => result.current.go("/same", { tab: "general" }))
    expect(mocks.scrollToTop).toHaveBeenCalledTimes(2)
    expect(mocks.markScrollFromBottom).toHaveBeenCalledTimes(2)
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: "/same", search: { tab: "general" } })
  })

  it("closes the mobile menu on deactivation, desktop transition, and route change", async () => {
    const { result, rerender } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    act(() => result.current.setMobileMenu(true))
    expect(result.current.mobileMenu).toBe(true)
    expect(mocks.focusOptions?.active).toBe(true)
    act(() => mocks.focusOptions?.onDeactivate?.())
    expect(result.current.mobileMenu).toBe(false)

    act(() => result.current.setMobileMenu(true))
    mocks.viewport = "desktop"
    rerender()
    await waitFor(() => expect(result.current.mobileMenu).toBe(false))

    mocks.viewport = "phone"
    rerender()
    await waitFor(() => expect(result.current.isMobile).toBe(true))
    act(() => result.current.setMobileMenu(true))
    mocks.pathname = "/events"
    rerender()
    await waitFor(() => expect(result.current.mobileMenu).toBe(false))
  })

  it("renders SSR-safe defaults on the first paint before reading media queries", async () => {
    mocks.viewport = "phone"
    mocks.reducedMotion = true
    const firstPaints: Array<{ viewport: string; reduced: boolean; menu: boolean }> = []
    const { result } = renderHook(() => {
      const logic = useNavbarLogic()
      firstPaints.push({
        viewport: logic.viewport,
        reduced: logic.prefersReducedMotion,
        menu: logic.mobileMenu,
      })
      return logic
    })

    expect(firstPaints[0]).toEqual({ viewport: "desktop", reduced: false, menu: false })
    await waitFor(() => expect(result.current.viewport).toBe("phone"))
    expect(result.current.prefersReducedMotion).toBe(true)
    expect(result.current.mobileMenu).toBe(false)
  })

  it("keeps an open menu while switching into the phone layout", async () => {
    mocks.viewport = "desktop"
    const { result, rerender } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isDesktop).toBe(true))

    act(() => result.current.setMobileMenu(true))
    mocks.viewport = "phone"
    rerender()

    await waitFor(() => expect(result.current.isMobile).toBe(true))
    expect(result.current.mobileMenu).toBe(true)
  })

  it("uses the navigation namespace and signs out through the shared auth flow", async () => {
    const { result } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    expect(mocks.namespaces.at(-1)).toEqual(["navigation"])
    expect(result.current).not.toHaveProperty("profileTitle")
    await act(async () => {
      result.current.onLogout()
      await Promise.resolve()
    })
    expect(mocks.logout).toHaveBeenCalledExactlyOnceWith()
    // A logout that another sign-in superseded leaves this page alone and says so.
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: false, failed: true })
    expect(mocks.logWarning).toHaveBeenCalledExactlyOnceWith(
      "Sign-out from the account menu left the account signed in"
    )
  })

  it("starts one sign-out for repeated clicks and holds the menu until it settles", async () => {
    let settle!: (signedOut: boolean) => void
    mocks.logout.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        settle = resolve
      })
    )
    const { result } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    act(() => {
      result.current.onLogout()
      result.current.onLogout()
    })
    act(() => result.current.onLogout())

    expect(mocks.logout).toHaveBeenCalledOnce()
    expect(useLogoutNoticeStore.getState().pending).toBe(true)

    await act(async () => {
      settle(true)
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/login", replace: true })
    )
    expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: false, failed: false })
  })

  it("gives up waiting for a sign-out that does not settle and reports it", async () => {
    mocks.logout.mockReturnValue(new Promise<boolean>(() => undefined))
    const { result } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))
    vi.useFakeTimers()
    try {
      act(() => result.current.onLogout())
      await act(() => vi.advanceTimersByTimeAsync(14_999))
      expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: true, failed: false })

      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: false, failed: true })
      expect(mocks.logWarning).toHaveBeenCalledExactlyOnceWith(
        "Sign-out from the account menu timed out"
      )
      expect(mocks.navigate).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)

      // The menu is usable again; the auth flow joins a repeat to the running sign-out.
      act(() => result.current.onLogout())
      expect(mocks.logout).toHaveBeenCalledTimes(2)
      expect(useLogoutNoticeStore.getState().pending).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports a sign-out that rejects", async () => {
    const failure = new Error("sign-out failed")
    mocks.logout.mockRejectedValueOnce(failure)
    const { result } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    act(() => result.current.onLogout())

    await waitFor(() =>
      expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(
        "Sign-out from the account menu failed",
        failure
      )
    )
    expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: false, failed: true })
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("leaves for the login page after a bounded wait when the account stays in the store", async () => {
    useAuthStore.setState({ user: { id: "signed-in" } as never })
    mocks.logout.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))
    vi.useFakeTimers()
    try {
      await act(async () => {
        result.current.onLogout()
        await Promise.resolve()
      })
      await act(() => vi.advanceTimersByTimeAsync(1_999))
      expect(mocks.navigate).not.toHaveBeenCalled()

      await act(() => vi.advanceTimersByTimeAsync(1))
    } finally {
      vi.useRealTimers()
    }
    expect(mocks.logWarning).toHaveBeenCalledExactlyOnceWith(
      "The signed-out account is still in the auth store; leaving for the login page"
    )
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/login", replace: true })
    // The settled wait no longer follows the store.
    act(() => useAuthStore.setState({ user: null }))
    expect(mocks.navigate).toHaveBeenCalledOnce()
  })

  it("stops waiting for the auth store when the navbar unmounts", async () => {
    useAuthStore.setState({ user: { id: "signed-in" } as never })
    mocks.logout.mockResolvedValueOnce(true)
    const { result, unmount } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))
    vi.useFakeTimers()
    try {
      await act(async () => {
        result.current.onLogout()
        await Promise.resolve()
      })
      unmount()
      act(() => useAuthStore.setState({ user: null }))
      await vi.advanceTimersByTimeAsync(2_000)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.logWarning).not.toHaveBeenCalled()
  })

  it("does nothing more when the navbar unmounts before the sign-out settles", async () => {
    let settle!: (signedOut: boolean) => void
    mocks.logout.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        settle = resolve
      })
    )
    const { result, unmount } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    act(() => result.current.onLogout())
    unmount()
    await act(async () => {
      settle(false)
      await Promise.resolve()
    })

    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: false, failed: false })
  })

  it("starts but neither follows nor reports a sign-out requested after the navbar unmounted", async () => {
    let settle!: (signedOut: boolean) => void
    mocks.logout.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        settle = resolve
      })
    )
    const { result, unmount } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))
    const { onLogout } = result.current
    unmount()
    vi.useFakeTimers()
    try {
      onLogout()
      expect(mocks.logout).toHaveBeenCalledExactlyOnceWith()

      // The gone navbar neither holds the menu nor arms the sign-out timeout.
      await vi.advanceTimersByTimeAsync(0)
      expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: false, failed: false })
      expect(vi.getTimerCount()).toBe(0)

      settle(true)
      await vi.advanceTimersByTimeAsync(15_000)
    } finally {
      vi.useRealTimers()
    }
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.logWarning).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: false, failed: false })
  })

  it("reports a sign-out from the account menu that could not finish", async () => {
    const failure = new Error("navigation failed")
    mocks.logout.mockResolvedValueOnce(true)
    mocks.navigate.mockRejectedValueOnce(failure)
    const { result } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    act(() => result.current.onLogout())

    await waitFor(() =>
      expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(
        "Sign-out from the account menu failed",
        failure
      )
    )
    expect(useLogoutNoticeStore.getState()).toMatchObject({ pending: false, failed: true })
  })

  it("leaves for the login page once the signed-out account leaves the auth store", async () => {
    useAuthStore.setState({ user: { id: "signed-in" } as never, loading: true })
    mocks.logout.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    await act(async () => {
      result.current.onLogout()
      await Promise.resolve()
    })
    // The public /login guard reads the store and would send a stored account back.
    act(() => useAuthStore.setState({ loading: false }))
    expect(mocks.navigate).not.toHaveBeenCalled()

    act(() => useAuthStore.setState({ user: null }))

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/login", replace: true })
    )
  })

  it("leaves for the login page at once when the store already holds no account", async () => {
    mocks.logout.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    act(() => result.current.onLogout())

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/login", replace: true })
    )
  })

  it("compares navigation targets against the current route after it changes", async () => {
    mocks.samePathFor = (pathname) => (to) => to === pathname
    const { result, rerender } = renderHook(() => useNavbarLogic())
    await waitFor(() => expect(result.current.isMobile).toBe(true))

    mocks.pathname = "/news"
    rerender()
    expect(result.current.isSameTarget("/news")).toBe(true)
    act(() => result.current.go("/news"))

    expect(mocks.scrollToTop).toHaveBeenCalledWith("smooth")
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})

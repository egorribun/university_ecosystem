type _MockedModuleType1 = typeof import("@sentry/react")
type _MockedModuleType2 = typeof import("focus-trap")
import type { ReactNode } from "react"
import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const authState = vi.hoisted(() => ({
  isAuth: true,
}))

const sentryCaptureException = vi.hoisted(() => vi.fn())

vi.mock("@sentry/react", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    captureException: sentryCaptureException,
  }
})

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType2>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { displayCheck: "none" },
      }),
  }
})

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: {
      id: "user-1",
      email: "jane.doe@example.edu",
      full_name: "Jane Doe",
      role: "student",
      avatar_url: "",
      avatar_updated_at: 1,
    },
    isAuth: authState.isAuth,
    loading: false,
    logout: vi.fn(async () => true),
  }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
}))

vi.mock("@/components/feedback/NotificationsBell", () => ({
  default: () => <div data-testid="notifications-bell" />,
}))

vi.mock("@/components/layout/MessengerButton", () => ({
  default: () => <button data-testid="messenger-button">Messenger</button>,
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt }: { alt: string }) => <img src="avatar" alt={alt} data-testid="smart-image" />,
}))

const originalRequestIdleCallback = Object.getOwnPropertyDescriptor(window, "requestIdleCallback")
const originalCancelIdleCallback = Object.getOwnPropertyDescriptor(window, "cancelIdleCallback")

const restoreWindowProperty = (
  name: "requestIdleCallback" | "cancelIdleCallback",
  descriptor?: PropertyDescriptor
) => {
  if (descriptor) {
    Object.defineProperty(window, name, descriptor)
  } else {
    Reflect.deleteProperty(window, name)
  }
}

const setIdleCallbacks = (
  requestIdleCallback: Window["requestIdleCallback"],
  cancelIdleCallback: Window["cancelIdleCallback"]
) => {
  Object.defineProperty(window, "requestIdleCallback", {
    configurable: true,
    writable: true,
    value: requestIdleCallback,
  })
  Object.defineProperty(window, "cancelIdleCallback", {
    configurable: true,
    writable: true,
    value: cancelIdleCallback,
  })
}

const clearIdleCallbacks = () => {
  Reflect.deleteProperty(window, "requestIdleCallback")
  Reflect.deleteProperty(window, "cancelIdleCallback")
}

const setupMatchMedia = ({ mobile, reducedMotion }: { mobile: boolean; reducedMotion: boolean }) =>
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        media: query,
        matches: query.includes("max-width")
          ? mobile
          : query.includes("prefers-reduced-motion")
            ? reducedMotion
            : false,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList
  )

const importFreshNavbar = async () => {
  const [{ renderWithRouter }, { default: Navbar }] = await Promise.all([
    import("@/tests/helpers/renderWithRouter"),
    import("../Navbar"),
  ])
  return () =>
    renderWithRouter({
      ui: Navbar,
      path: "/dashboard",
      initialPath: "/dashboard",
    })
}

// Every test gets a fresh module/context graph so tests are order-independent
// even under -t or shuffle, without mixing AppShellContext instances.
const loadRealNavbar = async () => {
  vi.resetModules()
  vi.doUnmock("../MobileMenu")
  return importFreshNavbar()
}

const loadMockedNavbar = async (factory: () => { default: () => ReactNode }) => {
  vi.resetModules()
  vi.doMock("../MobileMenu", factory)
  return importFreshNavbar()
}

describe("Navbar lazy MobileMenu edge cases", () => {
  beforeEach(() => {
    authState.isAuth = true
    setupMatchMedia({ mobile: true, reducedMotion: false })
    document.body.className = ""
    document.body.style.overflow = ""
    window.sessionStorage.clear()
  })

  afterEach(() => {
    vi.doUnmock("../MobileMenu")
    restoreWindowProperty("requestIdleCallback", originalRequestIdleCallback)
    restoreWindowProperty("cancelIdleCallback", originalCancelIdleCallback)
    vi.restoreAllMocks()
    document.body.className = ""
    document.body.style.overflow = ""
  })

  it("loads MobileMenu for the first time when the idle preload callback runs", async () => {
    let preloadCalls = 0
    const renderNavbar = await loadMockedNavbar(() => {
      preloadCalls += 1
      return { default: () => null }
    })
    let capturedCallback: IdleRequestCallback | undefined
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>((callback) => {
      capturedCallback = callback
      return 202
    })
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)

    await renderNavbar()
    await screen.findByRole("button", { name: "Open menu" })

    expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function), { timeout: 2_000 })
    expect(capturedCallback).toBeDefined()
    expect(preloadCalls).toBe(0)

    await act(async () => {
      capturedCallback?.({ didTimeout: false, timeRemaining: () => 50 })
      await vi.dynamicImportSettled()
    })

    const placeholder = document.getElementById("mobile-drawer")
    expect(preloadCalls).toBe(1)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(placeholder).toBeInTheDocument()
    expect(placeholder).not.toBeVisible()
  })

  it("cancels pending idle preload and skips rescheduling on open and close", async () => {
    const renderNavbar = await loadRealNavbar()
    const user = userEvent.setup()
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>(() => 77)
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)

    await renderNavbar()
    const burger = await screen.findByRole("button", { name: "Open menu" })

    expect(requestIdleCallback).toHaveBeenCalledTimes(1)
    expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function), { timeout: 2_000 })
    expect(cancelIdleCallback).not.toHaveBeenCalled()

    await user.click(burger)
    await screen.findByRole("dialog")

    expect(cancelIdleCallback).toHaveBeenCalledTimes(1)
    expect(cancelIdleCallback).toHaveBeenCalledWith(77)
    expect(requestIdleCallback).toHaveBeenCalledTimes(1)

    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    await waitFor(() => expect(burger).toHaveAttribute("aria-expanded", "false"))

    expect(requestIdleCallback).toHaveBeenCalledTimes(1)
  })

  it("omits the drawer account card when isAuth is false even if user is present", async () => {
    const renderNavbar = await loadRealNavbar()
    const user = userEvent.setup()
    authState.isAuth = false

    await renderNavbar()
    const burger = await screen.findByRole("button", { name: "Open menu" })

    await user.click(burger)
    await screen.findByRole("dialog")

    expect(screen.queryByRole("button", { name: "Account: Jane Doe" })).not.toBeInTheDocument()
  })

  it("shows the drawer account card when isAuth is true and user is present", async () => {
    const renderNavbar = await loadRealNavbar()
    const user = userEvent.setup()
    authState.isAuth = true

    await renderNavbar()
    const burger = await screen.findByRole("button", { name: "Open menu" })

    await user.click(burger)
    await screen.findByRole("dialog")

    expect(screen.getByRole("button", { name: "Account: Jane Doe" })).toBeInTheDocument()
  })

  it("reports mobile-menu to Sentry and resets trigger when MobileMenu throws", async () => {
    const renderError = new Error("Mobile menu render failed")
    const renderNavbar = await loadMockedNavbar(() => ({
      default: () => {
        throw renderError
      },
    }))
    const user = userEvent.setup()
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)

    try {
      await renderNavbar()
      const burger = await screen.findByRole("button", { name: "Open menu" })

      await user.click(burger)

      await waitFor(() => {
        expect(sentryCaptureException).toHaveBeenCalledWith(
          renderError,
          expect.objectContaining({
            contexts: expect.objectContaining({
              widget: { name: "mobile-menu" },
            }),
            tags: expect.objectContaining({
              errorBoundary: "widget",
              widget: "mobile-menu",
            }),
          })
        )
        expect(burger).toHaveAttribute("aria-expanded", "false")
        const placeholder = document.getElementById("mobile-drawer")
        expect(placeholder).toBeInTheDocument()
        expect(placeholder).not.toBeVisible()
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      })
    } finally {
      consoleErrorSpy.mockRestore()
      consoleWarnSpy.mockRestore()
    }
  })

  it("waits 200ms before the fallback preload loads MobileMenu on a fresh module", async () => {
    let preloadCalls = 0
    const renderNavbar = await loadMockedNavbar(() => {
      preloadCalls += 1
      return { default: () => null }
    })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const setTimeoutSpy = vi.spyOn(window, "setTimeout")
    try {
      clearIdleCallbacks()

      await renderNavbar()
      expect(screen.getByRole("button", { name: "Open menu" })).toBeInTheDocument()
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 200)
      expect(preloadCalls).toBe(0)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(199)
      })
      expect(preloadCalls).toBe(0)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      await act(async () => {
        await vi.dynamicImportSettled()
      })

      const placeholder = document.getElementById("mobile-drawer")
      expect(preloadCalls).toBe(1)
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(placeholder).toBeInTheDocument()
      expect(placeholder).not.toBeVisible()
    } finally {
      setTimeoutSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})

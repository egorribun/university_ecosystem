import type { ComponentProps, ReactNode } from "react"
import type * as FocusTrapModule from "focus-trap"
import type * as MobileMenuModule from "../MobileMenu"
import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import Navbar from "../Navbar"

const mobileMenuState = vi.hoisted(() => ({
  loadCalls: 0,
  mountCount: 0,
  unmountCount: 0,
  loadGate: null as Promise<void> | null,
}))

vi.mock("../MobileMenu", async (importOriginal) => {
  mobileMenuState.loadCalls += 1
  if (mobileMenuState.loadGate) {
    await mobileMenuState.loadGate
  }
  const [{ createElement, useEffect }, actual] = await Promise.all([
    import("react"),
    importOriginal<typeof MobileMenuModule>(),
  ])
  const RealMobileMenu = actual.default

  function TrackedMobileMenu(props: ComponentProps<typeof RealMobileMenu>) {
    useEffect(() => {
      mobileMenuState.mountCount += 1
      return () => {
        mobileMenuState.unmountCount += 1
      }
    }, [])

    return createElement(RealMobileMenu, props)
  }

  return {
    ...actual,
    default: TrackedMobileMenu,
  }
})

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<typeof FocusTrapModule>()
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
    isAuth: true,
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
  cancelIdleCallback?: Window["cancelIdleCallback"]
) => {
  Object.defineProperty(window, "requestIdleCallback", {
    configurable: true,
    writable: true,
    value: requestIdleCallback,
  })
  if (cancelIdleCallback) {
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      writable: true,
      value: cancelIdleCallback,
    })
  } else {
    Reflect.deleteProperty(window, "cancelIdleCallback")
  }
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

const getActiveElement = (): HTMLElement | null =>
  document.activeElement instanceof HTMLElement ? document.activeElement : null

const renderNavbar = () => {
  const Wrapped = () => (
    <AppShellProvider>
      <Navbar />
    </AppShellProvider>
  )
  return renderWithRouter({
    ui: Wrapped,
    path: "/dashboard",
    initialPath: "/dashboard",
  })
}

const renderIsolatedNavbar = async () => {
  vi.resetModules()
  mobileMenuState.loadCalls = 0
  mobileMenuState.mountCount = 0
  mobileMenuState.unmountCount = 0
  vi.doMock("../MobileMenu", async (importOriginal) => {
    mobileMenuState.loadCalls += 1
    if (mobileMenuState.loadGate) {
      await mobileMenuState.loadGate
    }
    const [{ createElement, useEffect }, actual] = await Promise.all([
      import("react"),
      importOriginal<typeof import("../MobileMenu")>(),
    ])
    const RealMobileMenu = actual.default

    function TrackedMobileMenu(props: ComponentProps<typeof RealMobileMenu>) {
      useEffect(() => {
        mobileMenuState.mountCount += 1
        return () => {
          mobileMenuState.unmountCount += 1
        }
      }, [])

      return createElement(RealMobileMenu, props)
    }

    return {
      ...actual,
      default: TrackedMobileMenu,
    }
  })

  const [
    { AppShellProvider: IsolatedAppShellProvider },
    { renderWithRouter: isolatedRenderWithRouter },
    { default: IsolatedNavbar },
  ] = await Promise.all([
    import("@/contexts/AppShellContext"),
    import("@/tests/helpers/renderWithRouter"),
    import("../Navbar"),
  ])

  const Wrapped = () => (
    <IsolatedAppShellProvider>
      <IsolatedNavbar />
    </IsolatedAppShellProvider>
  )
  return isolatedRenderWithRouter({
    ui: Wrapped,
    path: "/dashboard",
    initialPath: "/dashboard",
  })
}

// The first tests stay in one module instance so React contexts and i18n are not reloaded.
// The initial tests verify loadCalls stays 0 before the first lazy import, then
// the tap test gates that single first import to test Suspense and focus lifecycle.
// The preload tests reset modules to test each preload path from an empty cache.
describe("Navbar lazy MobileMenu loading", () => {
  beforeEach(() => {
    setupMatchMedia({ mobile: true, reducedMotion: false })
    document.body.className = ""
    document.body.style.overflow = ""
    window.sessionStorage.clear()
  })

  afterEach(() => {
    mobileMenuState.loadGate = null
    restoreWindowProperty("requestIdleCallback", originalRequestIdleCallback)
    restoreWindowProperty("cancelIdleCallback", originalCancelIdleCallback)
    vi.restoreAllMocks()
    document.body.className = ""
    document.body.style.overflow = ""
  })

  it("does not schedule preload or load MobileMenu on desktop viewport", async () => {
    setupMatchMedia({ mobile: false, reducedMotion: false })
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>(() => 1)
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)

    await renderNavbar()
    await screen.findByRole("link", { name: "News" })

    expect(document.getElementById("mobile-drawer")).not.toBeInTheDocument()
    expect(requestIdleCallback).not.toHaveBeenCalled()
    expect(mobileMenuState.loadCalls).toBe(0)
  })

  it("keeps a hidden drawer placeholder on phone, schedules idle preload, and cancels it on unmount", async () => {
    let nextHandle = 42
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>(() => nextHandle++)
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)

    const firstView = await renderNavbar()
    const burger = await screen.findByRole("button", { name: "Open menu" })
    const placeholder = document.getElementById("mobile-drawer")

    expect(burger).toHaveAttribute("aria-controls", "mobile-drawer")
    expect(placeholder).toBeInTheDocument()
    expect(placeholder).not.toBeVisible()
    expect(mobileMenuState.loadCalls).toBe(0)
    expect(requestIdleCallback).toHaveBeenCalledTimes(1)
    expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function), { timeout: 2_000 })

    firstView.unmount()
    expect(cancelIdleCallback).toHaveBeenCalledTimes(1)
    expect(cancelIdleCallback).toHaveBeenCalledWith(42)

    setIdleCallbacks(requestIdleCallback)
    const secondView = await renderNavbar()
    await screen.findByRole("button", { name: "Open menu" })

    expect(() => secondView.unmount()).not.toThrow()
    expect(mobileMenuState.loadCalls).toBe(0)
  })

  it("cancels the fallback preload timer on unmount when requestIdleCallback is unavailable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      clearIdleCallbacks()

      const view = await renderNavbar()
      expect(screen.getByRole("button", { name: "Open menu" })).toBeInTheDocument()
      expect(mobileMenuState.loadCalls).toBe(0)

      const timersBeforeUnmount = vi.getTimerCount()
      expect(timersBeforeUnmount).toBeGreaterThan(0)
      view.unmount()

      expect(vi.getTimerCount()).toBeLessThan(timersBeforeUnmount)

      await act(async () => {
        vi.advanceTimersByTime(200)
        await Promise.resolve()
      })
      expect(mobileMenuState.loadCalls).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("loads MobileMenu on tap before idle finishes, traps focus, closes on Escape, and stays mounted", async () => {
    const user = userEvent.setup()
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>(() => 101)
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)

    let releaseLoad = () => {}
    mobileMenuState.loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve
    })

    try {
      await renderNavbar()
      const burger = await screen.findByRole("button", { name: "Open menu" })
      const placeholder = document.getElementById("mobile-drawer")

      expect(placeholder).toBeInTheDocument()
      expect(placeholder).not.toBeVisible()
      expect(mobileMenuState.loadCalls).toBe(0)

      await user.click(burger)
      await waitFor(() => expect(mobileMenuState.loadCalls).toBe(1))

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(burger).toHaveAttribute("aria-expanded", "true")
      const pendingPlaceholder = document.getElementById("mobile-drawer")
      expect(pendingPlaceholder).toBeInTheDocument()
      expect(pendingPlaceholder).not.toBeVisible()

      await act(async () => {
        releaseLoad()
        await mobileMenuState.loadGate
        await vi.dynamicImportSettled()
      })

      const drawer = await screen.findByRole("dialog")
      expect(mobileMenuState.mountCount).toBe(1)
      expect(mobileMenuState.unmountCount).toBe(0)
      await waitFor(() => expect(document.body.style.overflow).toBe("hidden"))

      await waitFor(() => expect(drawer).toContainElement(getActiveElement()))

      await user.tab()
      expect(drawer).toContainElement(getActiveElement())

      await user.tab({ shift: true })
      expect(drawer).toContainElement(getActiveElement())

      await user.keyboard("{Escape}")

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
      await waitFor(() => expect(burger).toHaveAttribute("aria-expanded", "false"))
      await waitFor(() => expect(burger).toHaveFocus())
      expect(document.body.style.overflow).toBe("")

      const closedPlaceholder = document.getElementById("mobile-drawer")
      expect(closedPlaceholder).toBeInTheDocument()
      expect(closedPlaceholder).not.toBeVisible()
      expect(mobileMenuState.mountCount).toBe(1)
      expect(mobileMenuState.unmountCount).toBe(0)

      await user.click(burger)
      const reopenedDrawer = await screen.findByRole("dialog")
      expect(reopenedDrawer).toBeVisible()
      expect(mobileMenuState.mountCount).toBe(1)
      expect(mobileMenuState.unmountCount).toBe(0)
    } finally {
      releaseLoad()
      mobileMenuState.loadGate = null
    }
  })

  it("runs the idle preload callback on phone without mounting the drawer", async () => {
    let capturedCallback: IdleRequestCallback | undefined
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>((callback) => {
      capturedCallback = callback
      return 202
    })
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)

    const view = await renderIsolatedNavbar()
    try {
      await screen.findByRole("button", { name: "Open menu" })

      expect(mobileMenuState.loadCalls).toBe(0)
      expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function), { timeout: 2_000 })
      expect(capturedCallback).toBeDefined()

      await act(async () => {
        capturedCallback?.({ didTimeout: false, timeRemaining: () => 50 })
        await vi.dynamicImportSettled()
      })

      const placeholder = document.getElementById("mobile-drawer")
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(placeholder).toBeInTheDocument()
      expect(placeholder).not.toBeVisible()
      expect(mobileMenuState.mountCount).toBe(0)
      expect(mobileMenuState.loadCalls).toBe(1)
    } finally {
      view.unmount()
    }
  })

  it("runs the fallback preload timer after 200ms without mounting the drawer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let view: Awaited<ReturnType<typeof renderIsolatedNavbar>> | undefined
    try {
      clearIdleCallbacks()

      view = await renderIsolatedNavbar()
      expect(screen.getByRole("button", { name: "Open menu" })).toBeInTheDocument()
      expect(mobileMenuState.loadCalls).toBe(0)
      expect(vi.getTimerCount()).toBeGreaterThan(0)

      await act(async () => {
        vi.advanceTimersByTime(200)
        await vi.dynamicImportSettled()
      })

      const placeholder = document.getElementById("mobile-drawer")
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(placeholder).toBeInTheDocument()
      expect(placeholder).not.toBeVisible()
      expect(mobileMenuState.mountCount).toBe(0)
      expect(mobileMenuState.loadCalls).toBe(1)
    } finally {
      view?.unmount()
      vi.useRealTimers()
    }
  })
})

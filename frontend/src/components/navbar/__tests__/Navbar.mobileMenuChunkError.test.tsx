import type { ReactNode } from "react"
import type * as FocusTrapModule from "focus-trap"
import type * as MobileMenuModule from "../MobileMenu"
import { act, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import Navbar from "../Navbar"

const mobileMenuLoad = vi.hoisted(() => ({
  attempts: 0,
  shouldFail: true,
}))

vi.mock("../MobileMenu", async (importOriginal) => {
  mobileMenuLoad.attempts += 1
  if (mobileMenuLoad.shouldFail) {
    throw new Error("Failed to fetch dynamically imported module")
  }
  return importOriginal<typeof MobileMenuModule>()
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

const renderNavbar = (children?: ReactNode) => {
  const Wrapped = () => (
    <AppShellProvider>
      <Navbar />
      {children}
    </AppShellProvider>
  )
  return renderWithRouter({
    ui: Wrapped,
    path: "/dashboard",
    initialPath: "/dashboard",
  })
}

describe("Navbar MobileMenu chunk error handling", () => {
  beforeEach(() => {
    mobileMenuLoad.attempts = 0
    mobileMenuLoad.shouldFail = true
    window.sessionStorage.clear()
    document.body.className = ""
    document.body.style.overflow = ""
    setupMatchMedia({ mobile: true, reducedMotion: false })
  })

  afterEach(() => {
    restoreWindowProperty("requestIdleCallback", originalRequestIdleCallback)
    restoreWindowProperty("cancelIdleCallback", originalCancelIdleCallback)
    vi.restoreAllMocks()
    document.body.className = ""
    document.body.style.overflow = ""
  })

  it("does not leave an unhandled rejection when idle preload fails", async () => {
    let capturedCallback: IdleRequestCallback | undefined
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>((callback) => {
      capturedCallback = callback
      return 202
    })
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)

    const onUnhandled = vi.fn()
    process.on("unhandledRejection", onUnhandled)

    try {
      await renderNavbar()
      await screen.findByRole("button", { name: "Open menu" })

      expect(capturedCallback).toBeDefined()

      await act(async () => {
        capturedCallback?.({ didTimeout: false, timeRemaining: () => 50 })
        await vi.dynamicImportSettled()
      })

      expect(onUnhandled).not.toHaveBeenCalled()
      expect(mobileMenuLoad.attempts).toBe(1)
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("keeps the page rendered and resets the trigger when opening MobileMenu fails to load", async () => {
    const user = userEvent.setup()
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>(() => 303)
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)

    try {
      await renderNavbar(<main>Page content stays visible</main>)
      const burger = await screen.findByRole("button", { name: "Open menu" })

      await user.click(burger)

      await waitFor(() => {
        expect(mobileMenuLoad.attempts).toBe(1)
        expect(screen.getByText("Page content stays visible")).toBeInTheDocument()
        expect(screen.getByRole("navigation")).toBeInTheDocument()
        expect(burger).toHaveAttribute("aria-expanded", "false")
        const placeholder = document.getElementById("mobile-drawer")
        expect(placeholder).toBeInTheDocument()
        expect(placeholder).not.toBeVisible()
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      })

      await user.click(burger)

      await waitFor(() => {
        expect(mobileMenuLoad.attempts).toBe(2)
        expect(burger).toHaveAttribute("aria-expanded", "false")
        const placeholder = document.getElementById("mobile-drawer")
        expect(placeholder).toBeInTheDocument()
        expect(placeholder).not.toBeVisible()
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      })

      mobileMenuLoad.shouldFail = false
      await user.click(burger)

      const drawer = await screen.findByRole("dialog")
      expect(drawer).toBeVisible()
      expect(burger).toHaveAttribute("aria-expanded", "true")
      expect(mobileMenuLoad.attempts).toBe(3)
    } finally {
      consoleErrorSpy.mockRestore()
      consoleWarnSpy.mockRestore()
    }
  })
})

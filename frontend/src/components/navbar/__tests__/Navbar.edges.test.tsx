type _MockedModuleType2 = typeof import("focus-trap")
import type { ReactNode } from "react"
import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const authState = vi.hoisted(() => ({
  isAuth: true,
}))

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

  it("cancels pending idle preload and skips rescheduling on open and close", async () => {
    const renderNavbar = await loadRealNavbar()
    const user = userEvent.setup()
    const requestIdleCallback = vi.fn<Window["requestIdleCallback"]>(() => 77)
    const cancelIdleCallback = vi.fn<Window["cancelIdleCallback"]>()
    setIdleCallbacks(requestIdleCallback, cancelIdleCallback)

    await renderNavbar()
    const burger = await screen.findByRole("button", { name: "Open menu" })

    expect(requestIdleCallback).toHaveBeenCalledTimes(1)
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

  it.each([false, true])(
    "shows the drawer account card iff isAuth is true (isAuth=%s)",
    async (isAuth) => {
      const renderNavbar = await loadRealNavbar()
      const user = userEvent.setup()
      authState.isAuth = isAuth

      await renderNavbar()
      await user.click(await screen.findByRole("button", { name: "Open menu" }))
      await screen.findByRole("dialog")

      const accountCard = screen.queryByRole("button", { name: "Account: Jane Doe" })
      if (isAuth) expect(accountCard).toBeInTheDocument()
      else expect(accountCard).not.toBeInTheDocument()
    }
  )
})

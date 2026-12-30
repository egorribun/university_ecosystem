type _MockedModuleType1 = typeof import("react")
import { render, screen, act } from "@testing-library/react"
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"

const reactEffects = vi.hoisted(() => ({ dependencies: [] as unknown[] }))

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    useEffect: (effect: Parameters<typeof actual.useEffect>[0], dependencies?: unknown[]) => {
      reactEffects.dependencies.push(dependencies)
      return actual.useEffect(effect, dependencies as Parameters<typeof actual.useEffect>[1])
    },
  }
})

const translation = vi.hoisted(() => ({
  useTranslation: vi.fn(() => ({
    t: (key: string, fallback?: string) => {
      const catalog: Record<string, string> = {
        "offlineIndicator.offline": "You're offline",
        "offlineIndicator.online": "Back online",
      }
      return catalog[key] ?? fallback ?? key
    },
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  })),
}))

vi.mock("react-i18next", () => ({
  useTranslation: translation.useTranslation,
}))

import { OfflineIndicator } from "@/components/feedback/OfflineIndicator"
import { TIMEOUTS } from "@/config/timeouts"

function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, writable: true, value })
}

afterEach(() => {
  vi.useRealTimers()
  setOnline(true)
})

beforeEach(() => {
  translation.useTranslation.mockClear()
  reactEffects.dependencies.length = 0
})

describe("OfflineIndicator", () => {
  it("shows no toast before a connection change", () => {
    setOnline(true)
    render(<OfflineIndicator />)
    expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()
    expect(translation.useTranslation).toHaveBeenCalledWith("system")
  })

  it("updates the same polite status region through connection changes", () => {
    vi.useFakeTimers()
    setOnline(true)
    render(<OfflineIndicator />)
    const status = screen.getByRole("status")
    expect(status).toBeEmptyDOMElement()
    expect(status).toHaveAttribute("aria-live", "polite")
    expect(status).toHaveAttribute("aria-atomic", "true")

    setOnline(false)
    act(() => {
      window.dispatchEvent(new Event("offline"))
    })
    expect(screen.getByRole("status")).toBe(status)
    expect(status).toHaveTextContent("You're offline")

    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    expect(screen.getByRole("status")).toBe(status)
    expect(status).toHaveTextContent("Back online")

    act(() => {
      vi.advanceTimersByTime(TIMEOUTS.OFFLINE_INDICATOR)
    })
    expect(screen.getByRole("status")).toBe(status)
    expect(status).toBeEmptyDOMElement()
  })

  it("shows the offline toast when navigator starts offline", async () => {
    setOnline(false)
    render(<OfflineIndicator />)
    const toast = await screen.findByTestId("offline-indicator-toast")
    expect(screen.getByRole("status")).toContainElement(toast)
    expect(toast).toHaveTextContent("You're offline")
    expect(toast).toHaveClass(
      "fixed",
      "inset-x-0",
      "bottom-[calc(var(--bottom-nav-h)+var(--safe-area-bottom)+1rem)]",
      "md:bottom-6",
      "mx-auto",
      "w-fit",
      "z-toast",
      "bg-(--warning-bg)",
      "border-(--warning-text)/[calc(var(--opacity-dim)*100%)]",
      "text-(--warning-text)"
    )
    expect(toast).not.toHaveClass("bottom-24")
  })

  it("reacts to offline → online events and auto-hides the back-online toast", () => {
    vi.useFakeTimers()
    setOnline(true)
    render(<OfflineIndicator />)
    expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()

    setOnline(false)
    act(() => {
      window.dispatchEvent(new Event("offline"))
    })
    const offlineToast = screen.getByTestId("offline-indicator-toast")
    expect(offlineToast).toHaveTextContent("You're offline")
    expect(offlineToast).toHaveClass(
      "bg-(--warning-bg)",
      "border-(--warning-text)/[calc(var(--opacity-dim)*100%)]",
      "text-(--warning-text)"
    )

    setOnline(true)
    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    const onlineToast = screen.getByTestId("offline-indicator-toast")
    expect(onlineToast).toHaveTextContent("Back online")
    expect(onlineToast).toHaveClass(
      "bg-(--success-bg)",
      "border-(--success-text)/[calc(var(--opacity-dim)*100%)]",
      "text-(--success-text)"
    )

    act(() => {
      vi.advanceTimersByTime(TIMEOUTS.OFFLINE_INDICATOR + 100)
    })
    expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()
  })

  it("keeps an offline toast visible until the connection is restored", () => {
    vi.useFakeTimers()
    setOnline(false)
    render(<OfflineIndicator />)

    screen.getByText("You're offline")
    act(() => {
      vi.advanceTimersByTime(TIMEOUTS.OFFLINE_INDICATOR + 100)
    })
    expect(screen.getByText("You're offline")).toBeInTheDocument()
  })

  it("cancels a pending online hide timer when the connection drops again", () => {
    vi.useFakeTimers()
    setOnline(true)
    render(<OfflineIndicator />)

    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    screen.getByText("Back online")

    setOnline(false)
    act(() => {
      window.dispatchEvent(new Event("offline"))
    })
    screen.getByText("You're offline")

    act(() => {
      vi.advanceTimersByTime(TIMEOUTS.OFFLINE_INDICATOR + 100)
    })
    expect(screen.getByText("You're offline")).toBeInTheDocument()
  })

  it("removes browser event listeners on unmount", () => {
    setOnline(true)
    const removeEventListener = vi.spyOn(window, "removeEventListener")
    const { unmount } = render(<OfflineIndicator />)
    unmount()

    expect(removeEventListener).toHaveBeenCalledWith("online", expect.any(Function))
    expect(removeEventListener).toHaveBeenCalledWith("offline", expect.any(Function))
    removeEventListener.mockRestore()
  })

  it("registers the online and offline events with their canonical names", () => {
    const addEventListener = vi.spyOn(window, "addEventListener")
    render(<OfflineIndicator />)

    expect(addEventListener).toHaveBeenCalledWith("online", expect.any(Function))
    expect(addEventListener).toHaveBeenCalledWith("offline", expect.any(Function))
    addEventListener.mockRestore()
  })

  it("subscribes during the first commit before the portal is mounted", () => {
    const statusRegionsAtSubscription: (HTMLElement | null)[] = []
    const addEventListener = window.addEventListener.bind(window)
    const listenerSpy = vi
      .spyOn(window, "addEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "online" || type === "offline") {
          statusRegionsAtSubscription.push(screen.queryByRole("status"))
        }
        addEventListener(type, listener, options)
      })

    try {
      render(<OfflineIndicator />)
      expect(statusRegionsAtSubscription).toEqual([null, null])
    } finally {
      listenerSpy.mockRestore()
    }
  })

  it("keeps browser event subscriptions mount-scoped", () => {
    const { rerender } = render(<OfflineIndicator />)
    rerender(<OfflineIndicator />)

    expect(reactEffects.dependencies).toContainEqual([])
  })

  it("does not assume navigator exists during the initial effect", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: undefined })

    try {
      render(<OfflineIndicator />)
      expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor)
      else Reflect.deleteProperty(globalThis, "navigator")
    }
  })

  it("keeps all toast layout and motion classes stable", () => {
    setOnline(false)
    render(<OfflineIndicator />)

    const toast = screen.getByTestId("offline-indicator-toast")
    expect(toast).toHaveClass(
      "flex",
      "items-center",
      "rounded-lg",
      "border",
      "text-sm",
      "font-medium",
      "transition-opacity",
      "duration-slow",
      "ease-out",
      "animate-fade-in",
      "motion-reduce:transition-none",
      "motion-reduce:animate-none"
    )
    // A flat status pill in sentence case at the medium weight, without blur.
    expect(toast.className).not.toMatch(/uppercase|tracking-widest|blur|shadow-2xl/u)
    expect(toast.className.match(/\bfont-[a-z]+/gu)).toEqual(["font-medium"])
  })

  it("does not attempt to portal when the document disappears", () => {
    setOnline(false)
    const view = render(<OfflineIndicator />)
    expect(screen.getByRole("status")).toBeInTheDocument()

    vi.stubGlobal("document", undefined)
    try {
      view.rerender(<OfflineIndicator />)
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.queryByTestId("offline-indicator-toast")).not.toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

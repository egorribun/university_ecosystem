import { act, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type MotionProps = Record<string, unknown> & { children?: ReactNode }
type TranslationCall = { key: string; options?: Record<string, unknown> }
type TransCall = { i18nKey: string; components?: Record<string, ReactNode> }
type PushPrefs = {
  topicKeys: string[]
  topicState: Record<string, boolean>
  pushSupported: boolean
  notificationPermission: NotificationPermission
  notificationsEnabled: boolean
  pushBusy: boolean
  pushInitializing: boolean
  permissionText: string
  enableNotifications: () => Promise<void>
  disableNotifications: () => Promise<void>
  handleTopicToggle: (key: string) => () => void
  safariIOS: boolean
  safariGuideUrl: string
}

const state = vi.hoisted(() => ({
  motionCalls: [] as MotionProps[],
  translationCalls: [] as TranslationCall[],
  transCalls: [] as TransCall[],
  mediaQueries: [] as string[],
  reducedMotion: false,
  standalone: false,
  minimalUi: false,
  navigatorStandalone: undefined as boolean | undefined,
  onNotify: null as ((toast: unknown) => void) | null,
  pushPrefs: null as PushPrefs | null,
}))

vi.mock("framer-motion", async () => {
  const base = (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
  const baseMotionDiv = base.m.div
  if (!baseMotionDiv) throw new Error("framer-motion mock must expose m.div")
  const captureMotionDiv = (props: MotionProps) => {
    state.motionCalls.push(props)
    return baseMotionDiv(props)
  }
  const capturedMotion = new Proxy(base.m as object, {
    get(target, property, receiver) {
      if (property === "div") return captureMotionDiv
      return Reflect.get(target, property, receiver)
    },
  }) as typeof base.m

  return { ...base, m: capturedMotion, motion: capturedMotion }
})

vi.mock("react-i18next", () => ({
  useTranslation: (namespaces: string | string[]) => ({
    t: (key: string, options?: Record<string, unknown>) => {
      state.translationCalls.push({ key, options })
      return typeof options?.appName === "string" ? `${key} ${options.appName}` : key
    },
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
    // Keep this side effect in the hook body so namespace mutations are observable.
    ...(() => {
      state.translationCalls.push({
        key: "__namespace__",
        options: { namespaces },
      })
      return {}
    })(),
  }),
  Trans: (props: TransCall) => {
    state.transCalls.push(props)
    return props.i18nKey
  },
}))

vi.mock("@/hooks/usePushPreferences", () => ({
  usePushPreferences: (options?: { onNotify?: (toast: unknown) => void }) => {
    state.onNotify = options?.onNotify ?? null
    if (!state.pushPrefs) throw new Error("push preferences fixture was not initialized")
    return state.pushPrefs
  },
}))

import InstallPrompt, {
  isInstallPromptStandalone,
  isInstallPromptSuppressed,
  readInstallPromptDismissedAt,
} from "@/components/pwa/InstallPrompt"
import { PWA_REFRESH_EVENT, requestPushEducation } from "@/app/pwaEvents"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const INSTALL_DISMISS_KEY = "ecosystem.pwa.install.dismissedAt"
const PUSH_DISMISS_KEY = "ecosystem.push.education.dismissedAt:1"
const DISMISS_TTL = 7 * 24 * 60 * 60 * 1000
const render = (ui: Parameters<typeof rtlRender>[0]) => {
  const result = rtlRender(ui)
  act(() => requestPushEducation("1"))
  return result
}

function createPushPrefs(overrides: Partial<PushPrefs> = {}): PushPrefs {
  return {
    topicKeys: ["schedule", "news"],
    topicState: { schedule: true, news: false },
    pushSupported: true,
    notificationPermission: "default",
    notificationsEnabled: false,
    pushBusy: false,
    pushInitializing: false,
    permissionText: "default",
    enableNotifications: vi.fn(() => Promise.resolve()),
    disableNotifications: vi.fn(() => Promise.resolve()),
    handleTopicToggle: vi.fn(() => vi.fn()),
    safariIOS: false,
    safariGuideUrl: "https://support.apple.com/guide",
    ...overrides,
  }
}

function configureBrowserSurface(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => {
      state.mediaQueries.push(query)
      return {
        matches:
          query === "(prefers-reduced-motion: reduce)"
            ? state.reducedMotion
            : query === "(display-mode: standalone)"
              ? state.standalone
              : query === "(display-mode: minimal-ui)"
                ? state.minimalUi
                : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }
    }),
  })

  if (state.navigatorStandalone === undefined) {
    Reflect.deleteProperty(window.navigator, "standalone")
  } else {
    Object.defineProperty(window.navigator, "standalone", {
      configurable: true,
      value: state.navigatorStandalone,
    })
  }
}

type PromptEvent = Event & {
  prompt: ReturnType<typeof vi.fn>
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>
}

function makePromptEvent(
  outcome: "accepted" | "dismissed" = "accepted",
  prompt: ReturnType<typeof vi.fn> = vi.fn(() => Promise.resolve())
): PromptEvent {
  const event = new Event("beforeinstallprompt") as PromptEvent
  event.prompt = prompt
  event.userChoice = Promise.resolve({ outcome })
  return event
}

async function firePrompt(
  outcome: "accepted" | "dismissed" = "accepted",
  prompt?: ReturnType<typeof vi.fn>
): Promise<PromptEvent> {
  const event = makePromptEvent(outcome, prompt)
  await act(async () => {
    window.dispatchEvent(event)
    await Promise.resolve()
  })
  return event
}

function findMotionCall(predicate: (call: MotionProps) => boolean): MotionProps | undefined {
  return state.motionCalls.find(predicate)
}

function findPromptRoot(): HTMLElement {
  const root = document.querySelector(".fixed.z-toast.pointer-events-none")
  if (!(root instanceof HTMLElement)) throw new Error("install prompt root was not rendered")
  return root
}

function findPanelContent(root: HTMLElement): HTMLElement {
  const panel = Array.from(root.querySelectorAll("div")).find((element) => {
    const className = String(element.className)
    return className.includes("flex flex-col") && className.includes("gap-")
  })
  if (!(panel instanceof HTMLElement)) throw new Error("install prompt content was not rendered")
  return panel
}

beforeEach(() => {
  state.motionCalls.length = 0
  state.translationCalls.length = 0
  state.transCalls.length = 0
  state.mediaQueries.length = 0
  state.standalone = false
  state.minimalUi = false
  state.navigatorStandalone = undefined
  state.onNotify = null
  state.pushPrefs = createPushPrefs()
  window.localStorage.clear()
  useAuthStore.setState({
    user: { id: "1", email: "student@example.test", is_active: true } satisfies User,
    loading: false,
  })
  window.history.replaceState(null, "", "/events")
  vi.stubEnv("VITE_LHCI", "")
  configureBrowserSurface()
})

afterEach(() => {
  vi.unstubAllEnvs()
  window.localStorage.clear()
  Reflect.deleteProperty(window.navigator, "standalone")
})

describe("InstallPrompt mutation contracts", () => {
  it("keeps standalone detection and dismissal boundaries fail-closed", () => {
    expect(isInstallPromptStandalone()).toBe(false)

    state.standalone = true
    configureBrowserSurface()
    expect(isInstallPromptStandalone()).toBe(true)

    state.standalone = false
    state.minimalUi = true
    configureBrowserSurface()
    expect(isInstallPromptStandalone()).toBe(true)

    state.minimalUi = false
    state.navigatorStandalone = true
    configureBrowserSurface()
    expect(isInstallPromptStandalone()).toBe(true)

    state.navigatorStandalone = false
    configureBrowserSurface()
    expect(isInstallPromptStandalone()).toBe(false)

    expect(isInstallPromptSuppressed(100, 101)).toBe(true)
    expect(isInstallPromptSuppressed(101, 101)).toBe(false)
    expect(isInstallPromptSuppressed(101, 0)).toBe(false)
  })

  it("normalizes absent, invalid, finite, and storage-error dismissal values", () => {
    expect(readInstallPromptDismissedAt("missing")).toBe(0)
    window.localStorage.setItem("finite", "123")
    window.localStorage.setItem("invalid", "not-a-number")
    expect(readInstallPromptDismissedAt("finite")).toBe(123)
    expect(readInstallPromptDismissedAt("invalid")).toBe(0)

    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable")
    })
    try {
      expect(readInstallPromptDismissedAt("throws")).toBe(0)
    } finally {
      getItem.mockRestore()
    }
  })

  it("keeps all install, feedback, and update motion variants intact", async () => {
    render(<InstallPrompt />)
    const installVariants = await waitFor(() => {
      const call = findMotionCall((entry) =>
        String(entry.className).includes("fixed bottom-[calc(env(safe-area-inset-bottom)+5rem)]")
      )
      if (!call) throw new Error("install motion call not captured")
      return call
    })
    expect(installVariants.variants).toEqual({
      initial: { opacity: 0 },
      animate: { opacity: 1 },
      exit: { opacity: 0 },
    })

    await act(async () => {
      state.onNotify?.({ text: "saved", severity: "success" })
      await Promise.resolve()
    })
    const feedback = findMotionCall((entry) => String(entry.className).includes("top-24"))
    expect(feedback).toMatchObject({
      initial: { opacity: 0 },
      animate: { opacity: 1 },
      exit: { opacity: 0 },
    })

    const update = vi.fn(() => Promise.resolve())
    await act(async () => {
      window.dispatchEvent(new CustomEvent(PWA_REFRESH_EVENT, { detail: { update } }))
      await Promise.resolve()
    })
    const updateToast = findMotionCall((entry) => String(entry.className).includes("max-w-[28rem]"))
    expect(updateToast).toMatchObject({
      initial: { opacity: 0 },
      animate: { opacity: 1 },
      exit: { opacity: 0 },
    })
  })

  it("disables transitions under reduced motion for install, feedback, and update prompts", async () => {
    state.reducedMotion = true
    configureBrowserSurface()
    try {
      render(<InstallPrompt />)
      const installCall = await waitFor(() => {
        const call = findMotionCall((entry) =>
          String(entry.className).includes("fixed bottom-[calc(env(safe-area-inset-bottom)+5rem)]")
        )
        if (!call) throw new Error("install motion call not captured")
        return call
      })
      expect(installCall.initial).toBe(false)
      expect(installCall.transition).toEqual({ duration: 0 })

      await act(async () => {
        state.onNotify?.({ text: "boom", severity: "error" })
        await Promise.resolve()
      })
      const feedbackCall = findMotionCall((entry) => String(entry.className).includes("top-24"))
      expect(feedbackCall?.initial).toBe(false)
      expect(feedbackCall?.transition).toEqual({ duration: 0 })

      await act(async () => {
        window.dispatchEvent(
          new CustomEvent(PWA_REFRESH_EVENT, { detail: { update: vi.fn(() => Promise.resolve()) } })
        )
        await Promise.resolve()
      })
      const updateCall = findMotionCall((entry) =>
        String(entry.className).includes("max-w-[28rem]")
      )
      expect(updateCall?.initial).toBe(false)
      expect(updateCall?.transition).toEqual({ duration: 0 })
    } finally {
      state.reducedMotion = false
    }
  })

  it("uses both display-mode media queries and the navigator standalone flag", async () => {
    state.standalone = true
    const standaloneRender = render(<InstallPrompt />)
    await firePrompt()
    expect(screen.queryByText("system:installPrompt.installTitle")).not.toBeInTheDocument()
    expect(state.mediaQueries).toContain("(display-mode: standalone)")
    standaloneRender.unmount()

    state.standalone = false
    state.minimalUi = true
    state.mediaQueries.length = 0
    const minimalRender = render(<InstallPrompt />)
    await firePrompt()
    expect(screen.queryByText("system:installPrompt.installTitle")).not.toBeInTheDocument()
    expect(state.mediaQueries).toEqual([
      "(prefers-reduced-motion: reduce)",
      "(display-mode: standalone)",
      "(display-mode: minimal-ui)",
    ])
    minimalRender.unmount()

    state.standalone = false
    state.minimalUi = false
    state.navigatorStandalone = true
    configureBrowserSurface()
    const navigatorRender = render(<InstallPrompt />)
    await firePrompt()
    expect(screen.queryByText("system:installPrompt.installTitle")).not.toBeInTheDocument()
    navigatorRender.unmount()
  })

  it("does not parse an absent dismissal timestamp", () => {
    const finiteSpy = vi.spyOn(Number, "isFinite")
    try {
      render(<InstallPrompt />)
      expect(finiteSpy).not.toHaveBeenCalled()
    } finally {
      finiteSpy.mockRestore()
    }
  })

  it("registers and removes every lifecycle listener on unmount", () => {
    const removeSpy = vi.spyOn(window, "removeEventListener")
    const { unmount } = render(<InstallPrompt />)
    unmount()

    expect(removeSpy).toHaveBeenCalledWith(PWA_REFRESH_EVENT, expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith("beforeinstallprompt", expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith("appinstalled", expect.any(Function))
    removeSpy.mockRestore()
  })

  it("clears an install prompt and its persisted timestamp after appinstalled", async () => {
    render(<InstallPrompt />)
    await firePrompt()
    expect(screen.getByText(/system:installPrompt\.installTitle/)).toBeInTheDocument()
    window.localStorage.setItem(INSTALL_DISMISS_KEY, String(Date.now()))

    await act(async () => {
      window.dispatchEvent(new Event("appinstalled"))
      await Promise.resolve()
    })
    expect(screen.queryByText(/system:installPrompt\.installTitle/)).not.toBeInTheDocument()
    expect(window.localStorage.getItem(INSTALL_DISMISS_KEY)).toBeNull()
  })

  it("keeps the install button disabled while prompt() is pending and re-enables it", async () => {
    let resolvePrompt!: () => void
    const prompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve
        })
    )
    const user = userEvent.setup()
    render(<InstallPrompt />)
    await firePrompt("accepted", prompt)
    const installButton = screen.getByRole("button", { name: "system:installPrompt.install" })

    const choice = Promise.resolve({ outcome: "accepted" as const })
    const pendingEvent = makePromptEvent("accepted", prompt)
    pendingEvent.userChoice = choice
    await user.click(installButton)
    expect(installButton).toBeDisabled()

    await act(async () => {
      resolvePrompt()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      screen.queryByRole("button", { name: "system:installPrompt.install" })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/system:installPrompt\.installTitle/)).not.toBeInTheDocument()

    await firePrompt()
    expect(screen.getByRole("button", { name: "system:installPrompt.install" })).not.toBeDisabled()
  })

  it("suppresses an immediate second install event after dismissal", async () => {
    render(<InstallPrompt />)
    await firePrompt("dismissed")
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "system:installPrompt.install" }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      screen.queryByRole("button", { name: "system:installPrompt.install" })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/system:installPrompt\.installTitle/)).not.toBeInTheDocument()

    await firePrompt()
    expect(
      screen.queryByRole("button", { name: "system:installPrompt.install" })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/system:installPrompt\.installTitle/)).not.toBeInTheDocument()
  })

  it("suppresses an immediate second install event after prompt failure", async () => {
    const rejectedPrompt = vi.fn(() => Promise.reject(new Error("prompt unavailable")))
    render(<InstallPrompt />)
    await firePrompt("accepted", rejectedPrompt)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "system:installPrompt.install" }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      screen.queryByRole("button", { name: "system:installPrompt.install" })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/system:installPrompt\.installTitle/)).not.toBeInTheDocument()

    await firePrompt()
    expect(
      screen.queryByRole("button", { name: "system:installPrompt.install" })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/system:installPrompt\.installTitle/)).not.toBeInTheDocument()
  })

  it("shows push education exactly at the dismissal boundary", () => {
    const baseTime = 10_000_000
    vi.spyOn(Date, "now").mockReturnValue(baseTime + DISMISS_TTL)
    window.localStorage.setItem(PUSH_DISMISS_KEY, String(baseTime))

    render(<InstallPrompt />)
    expect(screen.getByText("system:installPrompt.notificationsTitle")).toBeInTheDocument()
  })

  it("initializes push dismissal only once across preference changes", async () => {
    const future = Date.now() + DISMISS_TTL
    const originalGetItem = Storage.prototype.getItem
    let pushReads = 0
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (key === PUSH_DISMISS_KEY) return pushReads++ === 0 ? String(future) : null
      return originalGetItem.call(this, key)
    })
    const { rerender } = render(<InstallPrompt />)
    expect(screen.queryByText("system:installPrompt.notificationsTitle")).not.toBeInTheDocument()

    state.pushPrefs = createPushPrefs({ notificationPermission: "denied" })
    rerender(<InstallPrompt />)
    await waitFor(() => {
      expect(screen.queryByText("system:installPrompt.notificationsTitle")).not.toBeInTheDocument()
    })
  })

  it("uses the single-panel gap and the divider only when both panels are visible", async () => {
    render(<InstallPrompt />)
    const pushOnlyRoot = findPromptRoot()
    expect(findPanelContent(pushOnlyRoot)).toHaveClass("gap-4")
    // The flat Card primitive adds no shadow; the floating prompt keeps its own.
    expect(pushOnlyRoot.querySelector(".z-toast.pointer-events-auto")).toHaveClass(
      "shadow-surface",
      "rounded-xl"
    )
    expect(
      Array.from(pushOnlyRoot.querySelectorAll("div")).filter((el) =>
        String(el.className).includes("h-px")
      )
    ).toHaveLength(0)

    await firePrompt()
    const bothRoot = findPromptRoot()
    expect(findPanelContent(bothRoot)).toHaveClass("gap-6")
    expect(
      Array.from(bothRoot.querySelectorAll("div")).filter((el) =>
        String(el.className).includes("h-px")
      )
    ).toHaveLength(1)
  })

  it("applies disabled contracts for contextual default-permission actions", async () => {
    state.pushPrefs = createPushPrefs({ notificationPermission: "default", pushBusy: true })
    const busyDefault = render(<InstallPrompt />)
    expect(screen.getByRole("button", { name: "system:installPrompt.allow" })).toBeDisabled()
    busyDefault.unmount()

    state.pushPrefs = createPushPrefs({ notificationPermission: "default", pushInitializing: true })
    const initializingDefault = render(<InstallPrompt />)
    expect(screen.getByRole("button", { name: "system:installPrompt.allow" })).toBeDisabled()
    initializingDefault.unmount()

    state.pushPrefs = createPushPrefs({ notificationPermission: "default" })
    render(<InstallPrompt />)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "system:installPrompt.allow" }))
    expect(state.pushPrefs.enableNotifications).toHaveBeenCalled()
  })

  it("passes the default-permission status interpolation value", () => {
    state.pushPrefs = createPushPrefs({ permissionText: "Ask" })
    render(<InstallPrompt />)
    expect(state.translationCalls).toContainEqual(
      expect.objectContaining({
        key: "system:installPrompt.status",
        options: expect.objectContaining({ status: "Ask" }),
      })
    )
  })

  it("keeps feedback severity styles and icons distinct", async () => {
    render(<InstallPrompt />)
    const severities = [
      ["error", "bg-error-bg text-error-text", "lucide-triangle-alert"],
      ["success", "bg-success-bg text-success-text", "lucide-circle-check"],
      ["info", "bg-surface-raised text-text-primary", "lucide-circle-check"],
    ] as const

    for (const [severity, expectedClass, iconClass] of severities) {
      await act(async () => {
        state.onNotify?.({ text: `feedback-${severity}`, severity })
        await Promise.resolve()
      })
      const text = await screen.findByText(`feedback-${severity}`)
      const container = text.closest("div")
      expect(container).toHaveClass(...expectedClass.split(" "))
      // Solid fills only: no translucent brand tint or blur behind the toast.
      expect(container?.className).not.toMatch(/blur|bg-brand\//u)
      expect(container?.querySelector("svg")).toHaveClass(iconClass)
      const closeButton = container?.querySelector("button")
      expect(closeButton).toBeInTheDocument()
      await userEvent.setup().click(closeButton as Element)
      await waitFor(() =>
        expect(screen.queryByText(`feedback-${severity}`)).not.toBeInTheDocument()
      )
    }
  })

  it("keeps an update toast open when no update callback is supplied", async () => {
    render(<InstallPrompt />)
    await act(async () => {
      window.dispatchEvent(new CustomEvent(PWA_REFRESH_EVENT, { detail: {} }))
      await Promise.resolve()
    })

    const user = userEvent.setup()
    await user.click(await screen.findByText("system:installPrompt.reload"))
    expect(screen.getByText("system:installPrompt.updateAvailable")).toBeInTheDocument()
  })

  it("exposes complete ARIA and keyboard contracts for all prompt actions", async () => {
    const user = userEvent.setup()
    render(<InstallPrompt />)
    const pushClose = screen.getByRole("button", {
      name: "system:installPrompt.notificationsClose",
    })
    await user.click(pushClose)
    await waitFor(() => {
      expect(screen.queryByText("system:installPrompt.notificationsTitle")).not.toBeInTheDocument()
    })

    await firePrompt()
    const installClose = screen.getByRole("button", { name: "system:installPrompt.closeOffer" })
    expect(installClose).toHaveClass("min-h-11", "min-w-11", "rounded-xl")
    await user.click(installClose)
    expect(
      screen.queryByRole("button", { name: "system:installPrompt.install" })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/system:installPrompt\.installTitle/)).not.toBeInTheDocument()
  })

  it("loads the namespace of the push education texts", () => {
    render(<InstallPrompt />)

    const namespaces = state.translationCalls
      .filter((call) => call.key === "__namespace__")
      .flatMap((call) => call.options?.namespaces)
    expect(namespaces).toContain("notifications")
  })

  it("follows the visual viewport only while a panel is shown", async () => {
    const viewport = Object.assign(new EventTarget(), { width: 300, offsetLeft: 40 })
    const listen = vi.spyOn(viewport, "addEventListener")
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport })
    state.pushPrefs = createPushPrefs({ pushSupported: false })

    render(<InstallPrompt />)
    expect(listen).not.toHaveBeenCalled()

    await firePrompt()
    expect(listen).toHaveBeenCalledWith("scroll", expect.any(Function))
    Reflect.deleteProperty(window, "visualViewport")
  })

  it("leaves the panel in its place within half a pixel of a full viewport", async () => {
    const clientWidth = document.documentElement.clientWidth
    const viewport = Object.assign(new EventTarget(), {
      width: clientWidth - 0.5,
      offsetLeft: 0.5,
    })
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport })

    render(<InstallPrompt />)
    await firePrompt()

    expect(findPromptRoot().style.width).toBe("")
    Reflect.deleteProperty(window, "visualViewport")
  })

  it("repositions the panel when the visual viewport is narrower than the layout width even at offset zero", async () => {
    const originalClientWidth = Object.getOwnPropertyDescriptor(
      document.documentElement,
      "clientWidth"
    )
    const viewport = Object.assign(new EventTarget(), {
      width: 300,
      offsetLeft: 0,
    })
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport })
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: 400,
    })
    try {
      render(<InstallPrompt />)
      await firePrompt()

      const root = findPromptRoot()
      expect(root.style.left).toBe("16px")
      expect(root.style.right).toBe("auto")
      expect(root.style.width).toBe("268px")
    } finally {
      Reflect.deleteProperty(window, "visualViewport")
      if (originalClientWidth) {
        Object.defineProperty(document.documentElement, "clientWidth", originalClientWidth)
      } else {
        Reflect.deleteProperty(document.documentElement, "clientWidth")
      }
    }
  })
})

import { useLayoutEffect } from "react"
import { act, cleanup, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList } from "@/tests/helpers/matchMedia"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import InstallPrompt, {
  isInstallPromptStandalone,
  isInstallPromptSuppressed,
} from "@/components/pwa/InstallPrompt"
import {
  clearPendingServiceWorkerUpdate,
  consumePendingPushEducation,
  dispatchServiceWorkerUpdate,
  getPendingServiceWorkerUpdate,
  requestPushEducation,
} from "@/app/pwaEvents"
import type { UsePushPreferencesOptions } from "@/hooks/usePushPreferences"
import enCommon from "@/i18n/locales/en/common.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import enNotifications from "@/i18n/locales/en/notifications.json"
import enSystem from "@/i18n/locales/en/system.json"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const push = vi.hoisted(() => ({
  supported: true,
  permission: "default" as NotificationPermission,
  busy: false,
  initializing: false,
  permissionText: "not requested",
  enable: vi.fn<() => Promise<void>>(),
  notify: undefined as UsePushPreferencesOptions["onNotify"],
}))

vi.mock("@/hooks/usePushPreferences", () => ({
  usePushPreferences: (options: UsePushPreferencesOptions) => {
    push.notify = options.onNotify
    return {
      pushSupported: push.supported,
      notificationPermission: push.permission,
      pushBusy: push.busy,
      pushInitializing: push.initializing,
      permissionText: push.permissionText,
      enableNotifications: push.enable,
    }
  },
}))

const announcer = vi.hoisted(() => ({
  fn: vi.fn<(message: string, politeness?: "polite" | "assertive") => void>(),
}))

vi.mock("@/components/ui/LiveRegionProvider", () => ({
  useAnnouncer: () => ({ announce: announcer.fn }),
}))

function CommitObserver({
  permission,
  onCommit,
}: {
  permission: NotificationPermission
  onCommit: (permission: NotificationPermission) => void
}) {
  useLayoutEffect(() => {
    onCommit(permission)
  }, [permission, onCommit])
  return null
}

const user: User = { id: "1", email: "student@example.test", is_active: true }
const INSTALL_DISMISS_KEY = "ecosystem.pwa.install.dismissedAt"
let previousAuth: Pick<ReturnType<typeof useAuthStore.getState>, "user" | "loading">
let previousHistory: { url: string; state: unknown }

function createDefaultI18n() {
  return createLazyI18n(
    {
      system: enSystem,
      navigation: enNavigation,
      notifications: enNotifications,
      common: enCommon,
    },
    { defaultNS: "common" }
  )
}

function dispatchBeforeInstallPrompt() {
  const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
    prompt: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    userChoice: Promise.resolve({ outcome: "accepted" as const }),
  })
  act(() => {
    window.dispatchEvent(event)
  })
  return event
}

beforeEach(() => {
  const { user: previousUser, loading } = useAuthStore.getState()
  previousAuth = { user: previousUser, loading }
  previousHistory = { url: window.location.href, state: window.history.state }
  consumePendingPushEducation(user.id)
  const pendingUpdate = getPendingServiceWorkerUpdate()
  if (pendingUpdate) clearPendingServiceWorkerUpdate(pendingUpdate)
  localStorage.clear()
  useAuthStore.setState({ user, loading: false })
  window.history.replaceState(null, "", "/events")
  vi.stubEnv("VITE_LHCI", "")
  push.supported = true
  push.permission = "default"
  push.busy = false
  push.initializing = false
  push.permissionText = "not requested"
  push.notify = undefined
  push.enable.mockReset().mockResolvedValue(undefined)
  announcer.fn = vi.fn<(message: string, politeness?: "polite" | "assertive") => void>()
})

afterEach(() => {
  cleanup()
  const pendingUpdate = getPendingServiceWorkerUpdate()
  if (pendingUpdate) clearPendingServiceWorkerUpdate(pendingUpdate)
  useAuthStore.setState(previousAuth)
  window.history.replaceState(previousHistory.state, "", previousHistory.url)
  consumePendingPushEducation(user.id)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  localStorage.clear()
})

describe("InstallPrompt lifecycle and guards", () => {
  it("reports non-standalone when window is unavailable and never suppresses non-positive deadlines", () => {
    vi.stubGlobal("window", undefined)
    try {
      expect(isInstallPromptStandalone()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }

    expect(isInstallPromptSuppressed(-1, 0)).toBe(false)
    expect(isInstallPromptSuppressed(-10, -5)).toBe(false)
    expect(isInstallPromptSuppressed(100, 200)).toBe(true)
  })

  it("loads system, navigation, and common translations for the install prompt and update toast", () => {
    const i18n = createDefaultI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <InstallPrompt />
      </I18nextProvider>
    )

    dispatchBeforeInstallPrompt()
    act(() => {
      dispatchServiceWorkerUpdate({
        update: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      })
    })

    expect(screen.getByRole("heading", { name: "Install “GUU Ecosystem”" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument()
  })

  it("forwards feedback and service-worker update announcements to an updated announcer callback", () => {
    const firstAnnounce = vi.fn<(message: string, politeness?: "polite" | "assertive") => void>()
    const secondAnnounce = vi.fn<(message: string, politeness?: "polite" | "assertive") => void>()
    announcer.fn = firstAnnounce

    const i18n = createDefaultI18n()
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <InstallPrompt />
      </I18nextProvider>
    )

    announcer.fn = secondAnnounce
    rerender(
      <I18nextProvider i18n={i18n}>
        <InstallPrompt />
      </I18nextProvider>
    )

    act(() => {
      push.notify?.({ text: "Notifications enabled", severity: "success" })
    })
    expect(secondAnnounce).toHaveBeenCalledWith("Notifications enabled", "polite")
    expect(firstAnnounce).not.toHaveBeenCalled()

    act(() => {
      dispatchServiceWorkerUpdate({
        update: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      })
    })
    expect(secondAnnounce).toHaveBeenCalledWith("Update available")
    expect(firstAnnounce).not.toHaveBeenCalled()
  })

  it("ignores appinstalled events and preserves stored install dismissal while running standalone", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      createMediaQueryList(query, query === "(display-mode: standalone)")
    )
    localStorage.setItem(INSTALL_DISMISS_KEY, "123456")

    const i18n = createDefaultI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <InstallPrompt />
      </I18nextProvider>
    )

    act(() => {
      window.dispatchEvent(new Event("appinstalled"))
    })

    expect(localStorage.getItem(INSTALL_DISMISS_KEY)).toBe("123456")
  })

  it("allows push education on nested paths ending in register or login, and hides an open panel on auth routes", () => {
    window.history.replaceState(null, "", "/events/register")
    const i18n = createDefaultI18n()
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <InstallPrompt />
      </I18nextProvider>
    )

    act(() => {
      requestPushEducation(user.id)
    })
    expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()

    window.history.replaceState(null, "", "/login")
    rerender(
      <I18nextProvider i18n={i18n}>
        <InstallPrompt />
      </I18nextProvider>
    )
    expect(screen.queryByRole("heading", { name: "Notifications" })).not.toBeInTheDocument()
  })

  it("hides the push education panel immediately on render commit when notification permission changes to granted", () => {
    let observedGrantedCommit = false
    let sawPanelAfterGrant = false
    const onCommit = (permission: NotificationPermission) => {
      if (permission === "granted") {
        observedGrantedCommit = true
        if (screen.queryByRole("heading", { name: "Notifications" }) !== null) {
          sawPanelAfterGrant = true
        }
      }
    }

    const i18n = createDefaultI18n()
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <InstallPrompt />
        <CommitObserver permission={push.permission} onCommit={onCommit} />
      </I18nextProvider>
    )

    act(() => {
      requestPushEducation(user.id)
    })
    expect(screen.getByRole("heading", { name: "Notifications" })).toBeInTheDocument()

    push.permission = "granted"
    rerender(
      <I18nextProvider i18n={i18n}>
        <InstallPrompt />
        <CommitObserver permission={push.permission} onCommit={onCommit} />
      </I18nextProvider>
    )

    expect(observedGrantedCommit).toBe(true)
    expect(sawPanelAfterGrant).toBe(false)
    expect(screen.queryByRole("heading", { name: "Notifications" })).not.toBeInTheDocument()
  })
})

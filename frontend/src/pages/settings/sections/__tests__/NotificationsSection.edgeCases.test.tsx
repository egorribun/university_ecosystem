// Behavioral mutation tests for NotificationsSection.tsx.
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { createHookWrapper, deferred } from "@/tests/helpers/testHarness"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enNotifications from "@/i18n/locales/en/notifications.json"
import enSettings from "@/i18n/locales/en/settings.json"
import type { UsePushPreferencesOptions } from "@/hooks/usePushPreferences"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import type { PushTopicsResponse } from "@/types/notifications"

type NotificationsApiModule = typeof import("@/api/notifications")
type PushSubscribeModule = typeof import("@/push/subscribe")
type UsePushPreferencesModule = typeof import("@/hooks/usePushPreferences")

const pushMocks = vi.hoisted(() => ({
  pushSupported: true,
  notificationPermission: "default" as NotificationPermission,
  notificationsEnabled: false,
  pushBusy: false,
  pushInitializing: false,
  permissionText: "not requested",
  enableNotifications: vi.fn(),
  disableNotifications: vi.fn(),
  topicKeys: ["news.published"] as const,
  topicState: { "news.published": true } as Record<string, boolean>,
  topicLabels: { "news.published": "Published news" } as Record<string, string>,
  topicsReady: true,
  topicsError: false,
  topicsFetching: false,
  refetchTopics: vi.fn(),
  handleTopicToggle: vi.fn(() => vi.fn()),
}))

const realPushMocks = vi.hoisted(() => ({
  fetchPushTopics: vi.fn<() => Promise<PushTopicsResponse>>(),
  isPushSupported: vi.fn<() => boolean>(),
  getOwnedPushSubscription: vi.fn<(userId: string | null) => Promise<PushSubscription | null>>(),
}))

vi.mock("@/api/notifications", async (importOriginal) => {
  const actual = await importOriginal<NotificationsApiModule>()
  return { ...actual, fetchPushTopics: realPushMocks.fetchPushTopics }
})

vi.mock("@/push/subscribe", async (importOriginal) => {
  const actual = await importOriginal<PushSubscribeModule>()
  return {
    ...actual,
    isPushSupported: realPushMocks.isPushSupported,
    getOwnedPushSubscription: realPushMocks.getOwnedPushSubscription,
  }
})

vi.mock("@/hooks/usePushPreferences", () => ({
  usePushPreferences: (options?: UsePushPreferencesOptions) => ({
    ...pushMocks,
    enableNotifications: async () => {
      pushMocks.enableNotifications()
      options?.onNotify?.({ text: "Notifications enabled", severity: "success" })
    },
  }),
}))

import { NotificationsSection } from "../NotificationsSection"

function createProps() {
  return {
    setSnackbar: vi.fn(),
    dndEnabled: true,
    dndStart: "22:00",
    dndEnd: "07:00",
    dndSaving: false,
    onDndToggle: vi.fn(),
    onDndStartChange: vi.fn(),
    onDndStartBlur: vi.fn(),
    onDndEndChange: vi.fn(),
    onDndEndBlur: vi.fn(),
  }
}

async function renderLazySection(overrides: Partial<ReturnType<typeof createProps>> = {}) {
  const failedNamespaces: string[] = []
  const instance = createLazyI18n(
    {
      settings: enSettings,
      notifications: enNotifications,
      common: enCommon,
    },
    { ...SUSPENDING_LAZY_I18N, failedNamespaces }
  )
  const props = { ...createProps(), ...overrides }
  const view = render(
    <I18nextProvider i18n={instance}>
      <NotificationsSection {...props} />
    </I18nextProvider>
  )
  await screen.findByRole("heading", { level: 2, name: enSettings.notifications.title })
  const accordion = screen.getByRole("button", {
    name: enSettings.notifications.push.title,
    description: enSettings.notifications.push.subtitle,
  })
  fireEvent.click(accordion)
  return { ...view, props, failedNamespaces }
}

describe("NotificationsSection edge cases", () => {
  beforeEach(() => {
    useAuthStore.setState({ user: testUser, loading: false })
    pushMocks.pushSupported = true
    pushMocks.notificationPermission = "default"
    pushMocks.notificationsEnabled = false
    pushMocks.pushBusy = false
    pushMocks.pushInitializing = false
    pushMocks.permissionText = "not requested"
    pushMocks.topicsReady = true
    pushMocks.topicsError = false
    pushMocks.topicsFetching = false
    pushMocks.enableNotifications.mockReset()
    pushMocks.disableNotifications.mockReset()
    pushMocks.refetchTopics.mockReset().mockResolvedValue(undefined)
    pushMocks.handleTopicToggle.mockReset().mockReturnValue(vi.fn())
    realPushMocks.fetchPushTopics.mockReset()
    realPushMocks.isPushSupported.mockReset()
    realPushMocks.getOwnedPushSubscription.mockReset()
  })

  afterEach(() => {
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
    vi.restoreAllMocks()
  })

  it("loads translations lazily, renders section copy and toggle labels, and forwards snackbar notifications", async () => {
    const { props, failedNamespaces } = await renderLazySection()

    expect(
      screen.getByRole("heading", { level: 2, name: enSettings.notifications.title })
    ).toBeInTheDocument()
    expect(screen.getByText(enSettings.notifications.subtitle)).toBeInTheDocument()
    expect(
      screen.getByText(enSettings.notifications.toggles.notifications.label)
    ).toBeInTheDocument()
    expect(screen.getByText(enSettings.notifications.toggles.dnd.label)).toBeInTheDocument()

    const dndSwitch = screen.getByRole("switch", {
      name: enSettings.notifications.toggles.dnd.aria,
    })
    expect(dndSwitch).toHaveAttribute("aria-label", enSettings.notifications.toggles.dnd.aria)

    fireEvent.click(
      screen.getByRole("switch", {
        name: enSettings.notifications.toggles.notifications.aria,
      })
    )
    expect(pushMocks.enableNotifications).toHaveBeenCalledOnce()
    expect(props.setSnackbar).toHaveBeenCalledWith({
      text: "Notifications enabled",
      severity: "success",
    })
    expect(failedNamespaces).toEqual([])
  })

  it("interpolates the browser permission text when notifications are denied", async () => {
    pushMocks.notificationPermission = "denied"
    pushMocks.permissionText = "blocked"

    const { failedNamespaces } = await renderLazySection()

    expect(screen.getByText("Current status: blocked")).toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  it("renders the inline status indicator while notification topics are fetching", async () => {
    pushMocks.topicsFetching = true

    const { failedNamespaces } = await renderLazySection()

    // The always-mounted connecting region is also a status; the loading line is the one with text.
    expect(screen.getByText(enSettings.notifications.loading)).toHaveAttribute("role", "status")
    expect(failedNamespaces).toEqual([])
  })

  it("renders the topics load error alert and retries without cancelling an active refetch", async () => {
    pushMocks.topicsError = true

    const { failedNamespaces } = await renderLazySection()

    expect(screen.getByRole("alert")).toHaveTextContent(enSettings.notifications.topics.loadError)
    const retryButton = screen.getByRole("button", { name: enCommon.statuses.tryAgain })
    expect(retryButton).toHaveAttribute("type", "button")
    fireEvent.click(retryButton)

    expect(pushMocks.refetchTopics).toHaveBeenCalledWith({ cancelRefetch: false })
    expect(failedNamespaces).toEqual([])
  })

  it.each<{
    scenario: string
    pushInitializing?: boolean
    pushSupported?: boolean
    notificationPermission?: NotificationPermission
    permissionText?: string
  }>([
    { scenario: "push is initializing", pushInitializing: true },
    { scenario: "push is unsupported", pushSupported: false },
    {
      scenario: "notification permission is denied",
      notificationPermission: "denied",
      permissionText: "blocked",
    },
  ])(
    "keeps quiet hours rendered, enabled, and interactive when $scenario",
    async ({ pushInitializing, pushSupported, notificationPermission, permissionText }) => {
      if (pushInitializing !== undefined) pushMocks.pushInitializing = pushInitializing
      if (pushSupported !== undefined) pushMocks.pushSupported = pushSupported
      if (notificationPermission !== undefined) {
        pushMocks.notificationPermission = notificationPermission
      }
      if (permissionText !== undefined) pushMocks.permissionText = permissionText

      const { props, failedNamespaces } = await renderLazySection()

      const dndSwitch = screen.getByRole("switch", {
        name: enSettings.notifications.toggles.dnd.aria,
      })
      const startInput = screen.getByLabelText(enSettings.dnd.start)
      const endInput = screen.getByLabelText(enSettings.dnd.end)

      expect(dndSwitch).toBeInTheDocument()
      expect(dndSwitch).toBeEnabled()
      expect(startInput).toBeInTheDocument()
      expect(startInput).toBeEnabled()
      expect(endInput).toBeInTheDocument()
      expect(endInput).toBeEnabled()

      fireEvent.click(dndSwitch)
      expect(props.onDndToggle).toHaveBeenCalledOnce()
      expect(props.onDndToggle).toHaveBeenCalledWith(expect.anything(), false)
      expect(failedNamespaces).toEqual([])
    }
  )

  it("turns push off when refetched device_fingerprints no longer include this subscription", async () => {
    const endpoint = "https://push.example.test/sub-1"
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint))
    const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")
    )
      .join("")
      .slice(0, 12)
    const subscription = { endpoint } as unknown as PushSubscription
    const ownedSubscription = deferred<PushSubscription | null>()
    const topicsPayload = (deviceFingerprints: string[]): PushTopicsResponse => ({
      allowed: ["news.published"],
      topics: [],
      has_preferences: false,
      updated_at: null,
      device_fingerprints: deviceFingerprints,
    })

    realPushMocks.isPushSupported.mockReturnValue(true)
    realPushMocks.getOwnedPushSubscription.mockReturnValue(ownedSubscription.promise)
    realPushMocks.fetchPushTopics.mockResolvedValue(topicsPayload([fingerprint]))

    const { usePushPreferences: useRealPushPreferences } =
      await vi.importActual<UsePushPreferencesModule>("@/hooks/usePushPreferences")
    const instance = createLazyI18n(
      {
        settings: enSettings,
        notifications: enNotifications,
        common: enCommon,
      },
      SUSPENDING_LAZY_I18N
    )
    const { queryClient, wrapper } = createHookWrapper(instance)
    try {
      const { result } = renderHook(() => useRealPushPreferences(), { wrapper })

      await waitFor(() => {
        expect(result.current.topicsReady).toBe(true)
        expect(result.current.topicsFetching).toBe(false)
        expect(realPushMocks.fetchPushTopics).toHaveBeenCalledTimes(1)
      })

      await act(async () => {
        ownedSubscription.resolve(subscription)
        await ownedSubscription.promise
      })

      await waitFor(() => {
        expect(result.current.pushInitializing).toBe(false)
        expect(result.current.notificationsEnabled).toBe(true)
        expect(realPushMocks.fetchPushTopics.mock.calls.length).toBeGreaterThanOrEqual(2)
        expect(result.current.topicsFetching).toBe(false)
      })

      const callsBeforeReplacement = realPushMocks.fetchPushTopics.mock.calls.length
      realPushMocks.fetchPushTopics.mockResolvedValue(topicsPayload(["other-device"]))

      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ["notifications", "push-topics"] })
      })

      expect(realPushMocks.fetchPushTopics.mock.calls.length).toBeGreaterThan(
        callsBeforeReplacement
      )
      await waitFor(() => {
        expect(result.current.notificationsEnabled).toBe(false)
      })
    } finally {
      queryClient.clear()
    }
  })

  it("keeps a detected subscription when cached device_fingerprints are stale until refetch resolves", async () => {
    const endpoint = "https://push.example.test/sub-stale"
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint))
    const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")
    )
      .join("")
      .slice(0, 12)
    const subscription = { endpoint } as unknown as PushSubscription
    const ownedSubscription = deferred<PushSubscription | null>()
    const freshRefetch = deferred<PushTopicsResponse>()
    const topicsPayload = (deviceFingerprints: string[]): PushTopicsResponse => ({
      allowed: ["news.published"],
      topics: [],
      has_preferences: false,
      updated_at: null,
      device_fingerprints: deviceFingerprints,
    })

    realPushMocks.isPushSupported.mockReturnValue(true)
    realPushMocks.getOwnedPushSubscription.mockReturnValue(ownedSubscription.promise)
    realPushMocks.fetchPushTopics
      .mockResolvedValueOnce(topicsPayload(["other-device"]))
      .mockImplementationOnce(() => freshRefetch.promise)

    const { usePushPreferences: useRealPushPreferences } =
      await vi.importActual<UsePushPreferencesModule>("@/hooks/usePushPreferences")
    const instance = createLazyI18n(
      {
        settings: enSettings,
        notifications: enNotifications,
        common: enCommon,
      },
      SUSPENDING_LAZY_I18N
    )
    const { queryClient, wrapper } = createHookWrapper(instance)
    try {
      const { result } = renderHook(() => useRealPushPreferences(), { wrapper })

      await waitFor(() => {
        expect(result.current.topicsReady).toBe(true)
        expect(result.current.topicsFetching).toBe(false)
        expect(realPushMocks.fetchPushTopics).toHaveBeenCalledTimes(1)
      })

      await act(async () => {
        ownedSubscription.resolve(subscription)
        await ownedSubscription.promise
      })

      await waitFor(() => {
        expect(realPushMocks.fetchPushTopics).toHaveBeenCalledTimes(2)
        expect(result.current.notificationsEnabled).toBe(true)
      })

      await act(async () => {
        freshRefetch.resolve(topicsPayload([fingerprint]))
        await freshRefetch.promise
      })

      await waitFor(() => {
        expect(result.current.topicsFetching).toBe(false)
      })
      expect(result.current.notificationsEnabled).toBe(true)
    } finally {
      queryClient.clear()
    }
  })

  it("keeps push enabled and handles endpoint fingerprint errors during reactive replacement checks", async () => {
    const endpoint = "https://push.example.test/sub-hash-error"
    const initialDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint))
    const fingerprint = Array.from(new Uint8Array(initialDigest), (byte) =>
      byte.toString(16).padStart(2, "0")
    )
      .join("")
      .slice(0, 12)
    const subscription = { endpoint } as unknown as PushSubscription
    const topicsPayload = (deviceFingerprints: string[]): PushTopicsResponse => ({
      allowed: ["news.published"],
      topics: [],
      has_preferences: false,
      updated_at: null,
      device_fingerprints: deviceFingerprints,
    })

    const ownedSubscription = deferred<PushSubscription | null>()
    realPushMocks.isPushSupported.mockReturnValue(true)
    realPushMocks.getOwnedPushSubscription.mockReturnValue(ownedSubscription.promise)
    realPushMocks.fetchPushTopics.mockResolvedValue(topicsPayload([fingerprint]))

    const { usePushPreferences: useRealPushPreferences } =
      await vi.importActual<UsePushPreferencesModule>("@/hooks/usePushPreferences")
    const instance = createLazyI18n(
      {
        settings: enSettings,
        notifications: enNotifications,
        common: enCommon,
      },
      SUSPENDING_LAZY_I18N
    )
    const { queryClient, wrapper } = createHookWrapper(instance)
    const digestSpy = vi.spyOn(crypto.subtle, "digest")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useRealPushPreferences(), { wrapper })

      await waitFor(() => {
        expect(result.current.topicsReady).toBe(true)
        expect(result.current.topicsFetching).toBe(false)
        expect(realPushMocks.fetchPushTopics).toHaveBeenCalledTimes(1)
      })

      await act(async () => {
        ownedSubscription.resolve(subscription)
        await ownedSubscription.promise
      })

      await waitFor(() => {
        expect(result.current.pushInitializing).toBe(false)
        expect(result.current.notificationsEnabled).toBe(true)
        expect(realPushMocks.fetchPushTopics.mock.calls.length).toBeGreaterThanOrEqual(2)
        expect(result.current.topicsFetching).toBe(false)
      })

      digestSpy.mockRejectedValueOnce(new Error("digest unavailable"))
      realPushMocks.fetchPushTopics.mockResolvedValue(topicsPayload(["other-device"]))

      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ["notifications", "push-topics"] })
      })

      await waitFor(() => {
        expect(digestSpy).toHaveBeenCalled()
        expect(warnSpy).toHaveBeenCalledWith(
          enNotifications.messages.detectFailed,
          expect.any(Error)
        )
        expect(result.current.topicsFetching).toBe(false)
      })
      expect(result.current.notificationsEnabled).toBe(true)
    } finally {
      warnSpy.mockRestore()
      digestSpy.mockRestore()
      queryClient.clear()
    }
  })
})

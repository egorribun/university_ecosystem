// Behavioral mutation tests for NotificationsSection.tsx.
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enNotifications from "@/i18n/locales/en/notifications.json"
import enSettings from "@/i18n/locales/en/settings.json"
import type { UsePushPreferencesOptions } from "@/hooks/usePushPreferences"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"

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
})

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enNotifications from "@/i18n/locales/en/notifications.json"
import enSettings from "@/i18n/locales/en/settings.json"
import type { PushConnectStatus } from "@/push/pushConnect"
import { useAuthStore } from "@/stores/useAuthStore"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { testUser } from "@/tests/mocks/handlers"

const pushMocks = vi.hoisted(() => ({
  pushSupported: true,
  notificationPermission: "default" as NotificationPermission,
  notificationsEnabled: false,
  pushBusy: false,
  pushConnectStatus: "idle" as PushConnectStatus,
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
  usePushPreferences: () => pushMocks,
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

async function renderSection(
  overrides: Partial<ReturnType<typeof createProps> & { dndToggleDisabled?: boolean }> = {}
) {
  const instance = createLazyI18n(
    {
      settings: enSettings,
      notifications: enNotifications,
      common: enCommon,
    },
    SUSPENDING_LAZY_I18N
  )
  const props = { ...createProps(), ...overrides }
  render(
    <I18nextProvider i18n={instance}>
      <NotificationsSection {...props} />
    </I18nextProvider>
  )
  await screen.findByRole("heading", { level: 2, name: enSettings.notifications.title })
  fireEvent.click(
    screen.getByRole("button", {
      name: enSettings.notifications.push.title,
      description: enSettings.notifications.push.subtitle,
    })
  )
  return { props }
}

describe("NotificationsSection contracts", () => {
  beforeEach(() => {
    useAuthStore.setState({ user: testUser, loading: false })
    pushMocks.pushSupported = true
    pushMocks.notificationPermission = "default"
    pushMocks.notificationsEnabled = false
    pushMocks.pushBusy = false
    pushMocks.pushConnectStatus = "idle"
    pushMocks.pushInitializing = false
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

  it("disables only the quiet-hours switch when dndToggleDisabled is true and dndSaving is false", async () => {
    const user = userEvent.setup()
    const { props } = await renderSection({ dndSaving: false, dndToggleDisabled: true })

    const toggle = screen.getByRole("switch", {
      name: enSettings.notifications.toggles.dnd.aria,
    })
    expect(toggle).toBeDisabled()
    expect(screen.getByLabelText(enSettings.dnd.start)).toBeEnabled()
    expect(screen.getByLabelText(enSettings.dnd.end)).toBeEnabled()

    await user.click(toggle)
    expect(props.onDndToggle).not.toHaveBeenCalled()
  })

  it("keeps the quiet-hours switch disabled while identity is unconfirmed even when dndToggleDisabled is false", async () => {
    useAuthStore.setState({ user: testUser, loading: true })
    await renderSection({ dndSaving: false, dndToggleDisabled: false })

    expect(
      screen.getByRole("switch", {
        name: enSettings.notifications.toggles.dnd.aria,
      })
    ).toBeDisabled()
  })

  it("disables both quiet-hours time inputs when quiet hours are off and not saving", async () => {
    await renderSection({ dndEnabled: false, dndSaving: false })

    expect(
      screen.getByRole("switch", {
        name: enSettings.notifications.toggles.dnd.aria,
      })
    ).toBeEnabled()
    expect(screen.getByLabelText(enSettings.dnd.start)).toBeDisabled()
    expect(screen.getByLabelText(enSettings.dnd.end)).toBeDisabled()
  })

  it("keeps the empty connecting status region mounted while push connection is idle", async () => {
    await renderSection()

    expect(screen.getByRole("status")).toBeEmptyDOMElement()
  })
})
